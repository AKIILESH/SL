/**
 * Serverless endpoint for fetching verified place photos via Google Places API (New).
 *
 * Caching & Terms compliance:
 * - Caches only place_id -> metadata mappings in memory (permitted indefinitely by Google).
 * - Does NOT persist photo binaries or photoUri strings beyond short runtime HTTP headers.
 * - Returns authorAttributions for required frontend display.
 */

const PLACES_API_BASE = "https://places.googleapis.com/v1";
const placeIdCache = new Map();

const STOP_WORDS = new Set([
  "the", "and", "at", "by", "in", "on", "to", "of", "for", "a", "an",
  "beach", "hotel", "hostel", "villa", "resort", "cafe", "restaurant",
  "bar", "club", "pool", "house", "bay", "fort", "airport", "international",
  "sri", "lanka", "india"
]);

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function significantTokens(str) {
  return normalizeText(str)
    .split(" ")
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function inferRegionCode(location) {
  const loc = normalizeText(location);
  if (loc.includes("chennai") || loc.includes("india")) return "IN";
  return "LK";
}

function getCountryCode(candidate) {
  const comps = Array.isArray(candidate && candidate.addressComponents) ? candidate.addressComponents : [];
  const country = comps.find((c) => Array.isArray(c.types) && c.types.includes("country"));
  return country && country.shortText ? country.shortText.toUpperCase() : "";
}

/**
 * Verify that a candidate place genuinely matches the requested place & location
 * so unrelated places with loosely similar names are rejected.
 */
function isVerifiedMatch(candidate, requestedPlace, requestedLocation) {
  if (!candidate || !candidate.displayName || !candidate.displayName.text) {
    return false;
  }

  const candName = normalizeText(candidate.displayName.text);
  const candAddr = normalizeText(candidate.formattedAddress || "");
  const reqPlaceNorm = normalizeText(requestedPlace);
  const expectedRegion = inferRegionCode(requestedLocation);

  // Check country via addressComponents first (formattedAddress often omits country when regionCode is set)
  const candCountry = getCountryCode(candidate);
  if (candCountry && candCountry !== expectedRegion) {
    return false;
  }
  if (!candCountry && candAddr) {
    if (expectedRegion === "LK") {
      const lkHints = ["sri lanka", "colombo", "galle", "ahangama", "madiha", "matara", "hiriketiya", "dickwella", "dikwella", "mirissa", "weligama", "katunayake"];
      if (!lkHints.some((h) => candAddr.includes(h))) return false;
    } else if (expectedRegion === "IN") {
      if (!candAddr.includes("india") && !candAddr.includes("chennai") && !candAddr.includes("tamil nadu")) return false;
    }
  }

  // Exact or substring match on normalized name (require non-trivial candidate name >= 3 chars)
  if (
    candName.length >= 3 &&
    significantTokens(candName).length >= 1 &&
    (candName.includes(reqPlaceNorm) || reqPlaceNorm.includes(candName))
  ) {
    return true;
  }

  // Token overlap check on significant name words (with simple plural stem)
  const placeTokens = significantTokens(requestedPlace);
  if (placeTokens.length === 0) {
    return false;
  }

  const candText = `${candName} ${candAddr}`;
  let matched = 0;
  for (const tok of placeTokens) {
    const stem = tok.length > 3 ? tok.replace(/s$/, "") : tok;
    if (candText.includes(tok) || candText.includes(stem)) {
      matched++;
    }
  }

  const requiredMatches = placeTokens.length === 1 ? 1 : Math.ceil(placeTokens.length * 0.5);
  return matched >= requiredMatches;
}

async function fetchPlaceDetails(placeId, apiKey) {
  const url = `${PLACES_API_BASE}/places/${encodeURIComponent(placeId)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "id,displayName,formattedAddress,photos"
    }
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Place Details failed (${res.status}): ${errText}`);
  }
  return res.json();
}

async function searchVerifiedPlace(place, location, apiKey) {
  const query = location ? `${place}, ${location}` : place;
  const regionCode = inferRegionCode(location);
  const body = {
    textQuery: query,
    languageCode: "en",
    regionCode,
    maxResultCount: 3
  };
  if (regionCode === "LK") {
    body.locationBias = {
      rectangle: {
        low: { latitude: 5.85, longitude: 79.65 },
        high: { latitude: 7.35, longitude: 81.20 }
      }
    };
  }

  const res = await fetch(`${PLACES_API_BASE}/places:searchText`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.addressComponents,places.photos"
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Text Search failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const candidates = Array.isArray(data.places) ? data.places : [];
  for (const cand of candidates) {
    if (isVerifiedMatch(cand, place, location) && Array.isArray(cand.photos) && cand.photos.length > 0) {
      return cand;
    }
  }
  return null;
}

async function fetchPhotoUri(photoName, apiKey, maxWidthPx = 400) {
  const url = `${PLACES_API_BASE}/${photoName}/media?maxWidthPx=${maxWidthPx}&skipHttpRedirect=true`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "X-Goog-Api-Key": apiKey
    }
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Place Photo failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data.photoUri || null;
}

function sendJson(res, status, payload, cacheSeconds = 0) {
  res.statusCode = status;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (cacheSeconds > 0) {
    res.setHeader("Cache-Control", `public, max-age=${cacheSeconds}, s-maxage=86400, stale-while-revalidate=604800`);
  } else {
    res.setHeader("Cache-Control", "no-store");
  }
  res.end(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    return res.end();
  }
  if (req.method !== "GET") {
    return sendJson(res, 405, { found: false, error: "method_not_allowed" });
  }

  const url = new URL(req.url, "http://localhost");
  const place = (url.searchParams.get("place") || "").trim();
  const location = (url.searchParams.get("location") || "").trim();
  const hintedPlaceId = (url.searchParams.get("placeId") || "").trim();
  const rawWidth = parseInt(url.searchParams.get("maxWidthPx") || "400", 10);
  const maxWidthPx = Number.isFinite(rawWidth) ? Math.min(Math.max(rawWidth, 200), 1600) : 400;

  if (!place) {
    return sendJson(res, 400, { found: false, error: "missing_place" });
  }

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey || apiKey === "your_google_places_api_key_here") {
    return sendJson(res, 200, { found: false, reason: "api_key_not_configured" });
  }

  const cacheKey = `${normalizeText(place)}|${normalizeText(location)}`;

  try {
    let placeObj = null;
    const cached = placeIdCache.get(cacheKey);

    if (cached && cached.notFound) {
      return sendJson(res, 200, { found: false, reason: "no_verified_match", cachedPlaceId: true }, 3600);
    }

    const knownPlaceId = (cached && cached.placeId) || hintedPlaceId;
    if (knownPlaceId) {
      try {
        placeObj = await fetchPlaceDetails(knownPlaceId, apiKey);
      } catch (_) {
        placeObj = null;
      }
      if (placeObj && placeObj.id) placeIdCache.set(cacheKey, { placeId: placeObj.id });
    }
    if (!placeObj) {
      placeObj = await searchVerifiedPlace(place, location, apiKey);
      if (!placeObj) {
        placeIdCache.set(cacheKey, { notFound: true });
        return sendJson(res, 200, { found: false, reason: "no_verified_match" }, 3600);
      }
      placeIdCache.set(cacheKey, { placeId: placeObj.id });
    }

    const photos = Array.isArray(placeObj.photos) ? placeObj.photos : [];
    if (photos.length === 0) {
      return sendJson(res, 200, { found: false, reason: "no_photos_available" }, 3600);
    }

    const primaryPhoto = photos[0];
    const photoUrl = await fetchPhotoUri(primaryPhoto.name, apiKey, maxWidthPx);
    if (!photoUrl) {
      return sendJson(res, 200, { found: false, reason: "photo_uri_unavailable" });
    }

    const attributions = Array.isArray(primaryPhoto.authorAttributions)
      ? primaryPhoto.authorAttributions.map((a) => ({
          displayName: a.displayName || "Google Maps Contributor",
          uri: a.uri || "https://maps.google.com"
        }))
      : [];

    return sendJson(
      res,
      200,
      {
        found: true,
        placeId: placeObj.id,
        placeName: (placeObj.displayName && placeObj.displayName.text) || place,
        formattedAddress: placeObj.formattedAddress || location,
        photoUrl,
        attributions,
        cachedPlaceId: Boolean(cached && cached.placeId)
      },
      3600
    );
  } catch (err) {
    console.error("[place-image]", place, location, err.message);
    return sendJson(res, 200, { found: false, reason: "upstream_error" });
  }
};
