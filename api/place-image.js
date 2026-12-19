/**
 * Serverless endpoint for fetching verified place photographs from Wikimedia Commons.
 *
 * Official API: https://commons.wikimedia.org/w/api.php
 * - Uses generator=search (namespace 6) + imageinfo (url|size|mime|extmetadata).
 * - Falls back to Wikipedia pageimages -> Commons imageinfo for landmarks/airports
 *   when Commons full-text search returns no match or is temporarily busy.
 * - Filters out non-photos (TIFF/SVG/PDF, logos, maps, flags, old book scans).
 * - Verifies geographic location + place keywords before accepting a match.
 * - Caches verified results in memory (never caches transient 429/busy errors).
 */

const COMMONS_API = "https://commons.wikimedia.org/w/api.php";
const WIKI_API = "https://en.wikipedia.org/w/api.php";
const USER_AGENT = "SriLankaTripGuide/1.0 (https://github.com/AKIILESH/SL)";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const cache = new Map();
const inFlight = new Map();

// Polite upstream rate limiter so Wikimedia Commons never gets burst-spammed
let lastUpstreamAt = 0;
let queueTail = Promise.resolve();

function scheduleUpstream(fn) {
  const run = async () => {
    const wait = Math.max(0, 650 - (Date.now() - lastUpstreamAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastUpstreamAt = Date.now();
    return fn();
  };
  const next = queueTail.then(run, run);
  queueTail = next.catch(() => {});
  return next;
}

const ALLOWED_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

const BLOCKED_TERMS = [
  "logo", "icon", "flag of", "coat of arms", "emblem", "crest", "seal of",
  "map of", "locator", "air routes", "destinations", "diagram", "chart",
  "pd-art", "artworks", "still life", "painting", "illustration", "drawing",
  "sketch", "book", "handbook", "1891", "1908", "1911", "poster", "menu",
  "proposed logo", "wordmark", "silhouette"
];

const STOP_WORDS = new Set([
  "the", "and", "at", "by", "in", "on", "to", "of", "for", "a", "an",
  "beach", "hotel", "hostel", "villa", "resort", "cafe", "restaurant",
  "bar", "club", "pool", "house", "bay", "fort", "airport", "international",
  "shop", "roti", "sri", "lanka", "india"
]);

function normalizeText(str) {
  return String(str || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/['’]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripHtml(str) {
  return String(str || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function significantTokens(str) {
  return normalizeText(str)
    .split(" ")
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function tokenMatches(haystack, token) {
  const stem = token.length > 3 ? token.replace(/s$/, "") : token;
  return haystack.includes(token) || haystack.includes(stem);
}

function extractCandidate(page) {
  const ii = Array.isArray(page.imageinfo) ? page.imageinfo[0] : null;
  if (!ii) return null;

  const mime = (ii.mime || "").toLowerCase();
  if (!ALLOWED_MIMES.has(mime)) return null;

  const width = Number(ii.width) || 0;
  const height = Number(ii.height) || 0;
  if (width < 400 || height < 250) return null;

  const em = ii.extmetadata || {};
  const rawTitle = page.title || "";
  const cleanTitle = rawTitle.replace(/^File:/i, "").replace(/\.[^.]+$/, "");
  const cats = stripHtml(em.Categories && em.Categories.value);
  const desc = stripHtml((em.ImageDescription && em.ImageDescription.value) || (em.ObjectName && em.ObjectName.value));
  const artist = stripHtml(em.Artist && em.Artist.value) || "Wikimedia Commons contributor";
  const licenseName = stripHtml(em.LicenseShortName && em.LicenseShortName.value) || "See Commons file page";
  const licenseUrl = (em.LicenseUrl && em.LicenseUrl.value) || ii.descriptionurl || "";

  const metaCombined = normalizeText(`${cleanTitle} ${cats} ${desc}`);
  for (const blocked of BLOCKED_TERMS) {
    if (metaCombined.includes(blocked)) return null;
  }

  return {
    pageTitle: rawTitle,
    title: cleanTitle,
    thumbUrl: ii.thumburl || ii.url,
    originalUrl: ii.url,
    commonsUrl: ii.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(rawTitle.replace(/ /g, "_"))}`,
    width,
    height,
    mime,
    description: desc.length > 180 ? desc.slice(0, 177) + "..." : desc,
    author: artist.length > 90 ? artist.slice(0, 87) + "..." : artist,
    licenseName,
    licenseUrl,
    _metaNorm: metaCombined,
    _titleNorm: normalizeText(cleanTitle),
    _catsNorm: normalizeText(cats)
  };
}

function scoreCandidate(cand, place, location, isManualSearch = false) {
  if (!cand) return -1;

  let score = 0;
  const ratio = cand.width / cand.height;

  // Prefer landscape photographs suitable for itinerary cards
  if (ratio >= 1.2 && ratio <= 2.3) score += 25;
  else if (ratio >= 0.95 && ratio < 1.2) score += 10;
  else if (ratio < 0.9) score -= 8;

  if (cand.width >= 1000) score += 10;
  if (cand.mime === "image/jpeg") score += 6;
  if (cand._catsNorm.includes("quality images") || cand._catsNorm.includes("featured pictures")) score += 15;

  if (isManualSearch) {
    const tokens = significantTokens(place);
    for (const t of tokens) {
      if (tokenMatches(cand._titleNorm, t)) score += 25;
      else if (tokenMatches(cand._metaNorm, t)) score += 12;
    }
    return score;
  }

  // Strict geographic verification
  const locNorm = normalizeText(location);
  const expectsSriLanka = locNorm.includes("sri lanka") ||
    ["colombo", "galle", "ahangama", "madiha", "matara", "hiriketiya", "dickwella", "mirissa", "weligama"].some((c) => locNorm.includes(c));
  const expectsIndia = locNorm.includes("india") || locNorm.includes("chennai");

  if (expectsSriLanka) {
    const hasLK = ["sri lanka", "colombo", "galle", "matara", "madiha", "ahangama", "hiriketiya", "dickwella", "dikwella", "mirissa", "weligama"]
      .some((k) => cand._metaNorm.includes(k));
    if (!hasLK) return -1;
    score += 20;
  } else if (expectsIndia) {
    const hasIN = ["india", "chennai", "tamil nadu", "madras"].some((k) => cand._metaNorm.includes(k));
    if (!hasIN) return -1;
    score += 20;
  }

  // Strict place keyword verification
  const placeTokens = significantTokens(place);
  if (placeTokens.length === 0) return -1;

  let titleHits = 0;
  let metaHits = 0;
  for (const tok of placeTokens) {
    if (tokenMatches(cand._titleNorm, tok)) titleHits++;
    if (tokenMatches(cand._metaNorm, tok)) metaHits++;
  }

  // Reject weak single-keyword coincidence when place has multiple distinctive words
  const required = placeTokens.length === 1 ? 1 : Math.ceil(placeTokens.length * 0.65);
  if (metaHits < required) return -1;

  score += titleHits * 30 + metaHits * 15;
  if (cand._titleNorm.includes(normalizeText(place))) score += 35;

  return score;
}

function serializeResult(cand, score) {
  return {
    thumbUrl: cand.thumbUrl,
    originalUrl: cand.originalUrl,
    commonsUrl: cand.commonsUrl,
    title: cand.title,
    description: cand.description,
    author: cand.author,
    licenseName: cand.licenseName,
    licenseUrl: cand.licenseUrl,
    width: cand.width,
    height: cand.height,
    confidence: score
  };
}

async function fetchJson(url) {
  return scheduleUpstream(async () => {
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (res.status === 429) {
      const err = new Error("rate_limited");
      err.transient = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data && data.error) {
      const err = new Error(data.error.code || "api_error");
      if (data.error.code === "cirrussearch-too-busy-error" || data.error.code === "ratelimited") {
        err.transient = true;
      }
      throw err;
    }
    return data;
  });
}

async function queryCommonsSearch(searchTerm, limit = 12) {
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: searchTerm,
    gsrnamespace: "6",
    gsrlimit: String(limit),
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiurlwidth: "800",
    format: "json"
  });
  const data = await fetchJson(`${COMMONS_API}?${params}`);
  return Object.values((data.query && data.query.pages) || {});
}

async function queryCommonsByFileTitle(fileTitle) {
  const normalized = fileTitle.startsWith("File:") ? fileTitle : `File:${fileTitle}`;
  const params = new URLSearchParams({
    action: "query",
    titles: normalized,
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiurlwidth: "800",
    format: "json"
  });
  const data = await fetchJson(`${COMMONS_API}?${params}`);
  return Object.values((data.query && data.query.pages) || {});
}

async function queryWikipediaFallback(place, location) {
  const wikiTerm = `${place}`.trim();
  const params = new URLSearchParams({
    action: "query",
    generator: "prefixsearch",
    gpssearch: wikiTerm,
    gpslimit: "3",
    prop: "pageimages|extracts",
    piprop: "name",
    exintro: "1",
    explaintext: "1",
    exchars: "280",
    format: "json"
  });
  const data = await fetchJson(`${WIKI_API}?${params}`);
  const wikiPages = Object.values((data.query && data.query.pages) || {});
  const locTokens = significantTokens(location);

  for (const wp of wikiPages) {
    if (!wp.pageimage) continue;
    const text = normalizeText(`${wp.title} ${wp.extract || ""}`);
    const titleMatch = significantTokens(place).every((t) => tokenMatches(normalizeText(wp.title), t));
    const locMatch = locTokens.length === 0 || locTokens.some((t) => tokenMatches(text, t));
    if (titleMatch && locMatch) {
      return await queryCommonsByFileTitle(wp.pageimage);
    }
  }
  return [];
}

async function findPlaceImages(place, location, isManualSearch = false) {
  const city = (location || "").split(",")[0].trim();
  const queries = isManualSearch
    ? [place]
    : [city && !normalizeText(place).includes(normalizeText(city)) ? `${place} ${city}` : place];

  const seenTitles = new Set();
  const candidates = [];
  let hadTransient = false;

  for (const q of queries) {
    try {
      const pages = await queryCommonsSearch(q, isManualSearch ? 10 : 12);
      for (const p of pages) {
        if (!p.title || seenTitles.has(p.title)) continue;
        seenTitles.add(p.title);
        const cand = extractCandidate(p);
        if (!cand) continue;
        const score = scoreCandidate(cand, place, location, isManualSearch);
        if (score >= (isManualSearch ? 0 : 45)) {
          candidates.push({ cand, score });
        }
      }
      if (!isManualSearch && candidates.length > 0) break;
    } catch (err) {
      if (err.transient) hadTransient = true;
    }
  }

  // Fallback via Wikipedia pageimage -> Commons imageinfo for landmarks/airports if Commons search yielded nothing
  if (!isManualSearch && candidates.length === 0) {
    try {
      const wikiCommonsPages = await queryWikipediaFallback(place, location);
      for (const p of wikiCommonsPages) {
        const cand = extractCandidate(p);
        if (!cand) continue;
        const score = scoreCandidate(cand, place, location, false);
        if (score >= 45) {
          candidates.push({ cand, score });
        }
      }
    } catch (err) {
      if (err.transient) hadTransient = true;
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  if (isManualSearch) {
    return {
      found: candidates.length > 0,
      results: candidates.slice(0, 6).map((c) => serializeResult(c.cand, c.score)),
      transient: hadTransient && candidates.length === 0
    };
  }

  if (candidates.length === 0) {
    return {
      found: false,
      reason: hadTransient ? "rate_limited" : "no_verified_match",
      transient: hadTransient
    };
  }

  const best = candidates[0];
  return {
    found: true,
    ...serializeResult(best.cand, best.score),
    cached: false
  };
}

function sendJson(res, status, payload, cacheSeconds = 0) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (cacheSeconds > 0) {
    res.setHeader("Cache-Control", `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`);
  } else {
    res.setHeader("Cache-Control", "no-store");
  }
  res.end(JSON.stringify(payload));
}

async function handler(req, res) {
  if (req.method !== "GET") {
    return sendJson(res, 405, { found: false, error: "method_not_allowed" });
  }

  const url = new URL(req.url, "http://localhost");
  const manualQuery = (url.searchParams.get("search") || "").trim();
  const place = (url.searchParams.get("place") || "").trim();
  const location = (url.searchParams.get("location") || "").trim();

  if (manualQuery) {
    const key = `search|${normalizeText(manualQuery)}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
      return sendJson(res, 200, { ...hit.data, cached: true }, 3600);
    }
    try {
      const result = await findPlaceImages(manualQuery, "", true);
      if (!result.transient) {
        cache.set(key, { ts: Date.now(), data: result });
      }
      return sendJson(res, 200, result, result.transient ? 0 : 3600);
    } catch (err) {
      return sendJson(res, 200, { found: false, results: [], reason: "upstream_error" });
    }
  }

  if (!place) {
    return sendJson(res, 400, { found: false, error: "missing_place" });
  }

  const cacheKey = `${normalizeText(place)}|${normalizeText(location)}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return sendJson(res, 200, { ...cached.data, cached: true }, 86400);
  }

  if (inFlight.has(cacheKey)) {
    const shared = await inFlight.get(cacheKey);
    return sendJson(res, 200, shared, shared.transient ? 0 : 86400);
  }

  const promise = findPlaceImages(place, location, false);
  inFlight.set(cacheKey, promise);

  try {
    const result = await promise;
    if (!result.transient) {
      cache.set(cacheKey, { ts: Date.now(), data: result });
    }
    return sendJson(res, 200, result, result.transient ? 0 : 86400);
  } catch (err) {
    console.error("[place-image]", place, location, err.message);
    return sendJson(res, 200, { found: false, reason: "upstream_error" });
  } finally {
    inFlight.delete(cacheKey);
  }
}

handler._internals = {
  extractCandidate,
  scoreCandidate,
  normalizeText,
  significantTokens,
  cache
};

module.exports = handler;
