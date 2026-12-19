# Sri Lanka South Coast Trip (30 Dec – 5 Jan)

Single-page travel itinerary, SVG outfit planner, packing checklist, and trip budget tracker — with automatic place photograph discovery powered by the **official Wikimedia Commons API**.

## Automatic Place Images Architecture

### 1. Backend / Serverless API (`api/place-image.js` & `server.js`)
- Uses the official Wikimedia Commons Action API:
  `https://commons.wikimedia.org/w/api.php` (`action=query`, `generator=search`, `gsrnamespace=6`, `prop=imageinfo`, `iiprop=url|size|mime|extmetadata`, `iiurlwidth=800`).
- Also resolves Wikipedia article lead images (`en.wikipedia.org/w/api.php` `pageimages`) back to their exact Wikimedia Commons `imageinfo` record when Commons full-text search yields no direct hit.
- **Image Selection & Accuracy:**
  - Filters to real photographs (`image/jpeg`, `image/png`, `image/webp`) with minimum `400×250` dimensions.
  - Excludes non-photos, logos, icons, flags, maps, diagrams, illustrations, and old book scans.
  - Verifies geographic context (Sri Lanka / city names) and place keyword overlap so loosely similar names do not return unrelated photos.
  - Scores and prefers landscape images suitable for itinerary cards.
- **Attribution & Licensing:**
  - Extracts `thumbUrl`, `originalUrl`, `commonsUrl` (`descriptionurl`), `description`, `author` (`Artist`), `licenseName` (`LicenseShortName`), and `licenseUrl` (`LicenseUrl`).
- **Performance & Rate Limiting:**
  - Caches verified results in memory (24h TTL) + `Cache-Control` HTTP headers, deduplicates concurrent lookups, and spaces upstream Wikimedia calls politely (never caching transient 429/busy responses).

### 2. Frontend Integration (`index.html` & `Sri Lanka South Coast_ 30 Dec to 5 Jan.html`)
- Automatically parses place names and locations from itinerary entries (`extractPlaceInfo` & `inferLocation`), including comma-separated entries such as `"Hiriketiya Beach, Sri Lanka"`.
- Loads images asynchronously via a sequential queue with `loading="lazy"` and a shimmer skeleton placeholder so itinerary rendering is never blocked.
- Persists fetched results in `localStorage` (`sl_commons_v1`, 24h TTL) so page reloads do not repeat API calls.
- Clicking any thumbnail (or fallback icon) opens a preview modal displaying the larger photograph, description, author, licence link, Wikimedia Commons file page link, and original image link — plus a **Replace photo** tool to search Wikimedia Commons manually or paste a custom URL (`sl_custom_imgs_v1`).

## Running Locally & Deploying

No API keys are required.

```bash
# Run local server (serves static site + /api/place-image)
node server.js
```

Open [http://localhost:8080](http://localhost:8080).

### Vercel Deployment
Import this repository in [Vercel](https://vercel.com/new) — `api/place-image.js` is deployed automatically as a zero-config Serverless Function alongside `index.html`.
