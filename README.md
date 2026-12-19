# Sri Lanka South Coast Trip (30 Dec – 5 Jan)

Single-page travel itinerary, SVG outfit planner, packing checklist, and trip budget tracker — with automatic place photo discovery powered by **Google Places API (New)**.

## Automatic Place Images Architecture

- **Frontend (`index.html` / `Sri Lanka South Coast_ 30 Dec to 5 Jan.html`)**:
  - Automatically parses place names & locations from itinerary items.
  - Displays a skeleton placeholder while loading asynchronously, then renders a `68×68` rounded thumbnail (`loading="lazy"`) with a clickable lightbox modal for larger preview and Google Maps photo attribution.
  - Deduplicates client-side requests per place and renders category-specific SVG fallbacks when no verified photo is available.
- **Backend (`api/place-image.js` & `server.js`)**:
  - Serverless endpoint `GET /api/place-image?place=...&location=...` compatible with both **Vercel** and the local Node dev server (`server.js`).
  - Keeps `GOOGLE_PLACES_API_KEY` strictly on the server (never exposed in frontend code).
  - Verifies returned place names and addresses against the requested place & region before returning a photo, preventing unrelated matches.
  - Complies with Google Maps Platform Terms of Service: caches only `place_id` in server memory (not photo binaries or permanent `photoUri` storage) and forwards `authorAttributions`.

---

## Google Places API Setup

### 1. Enable the Required Google Cloud API
1. Open the [Google Cloud Console](https://console.cloud.google.com/) and select or create a project.
2. Ensure **Billing** is enabled on the project (required by Google Maps Platform; includes monthly free-tier credit).
3. Go to **APIs & Services → Library**, search for **Places API (New)**, and click **Enable**.
   > **Important:** Enable **Places API (New)** (`places.googleapis.com`), *not* only the legacy Places API.
4. Go to **APIs & Services → Credentials → Create Credentials → API key**.
5. *(Recommended)* Restrict the API key under **API restrictions** → **Restrict key** → select **Places API (New)**. Do **not** add HTTP referrer restrictions if calling from a backend/serverless function — keep it restricted by API and never commit the key to Git.

### 2. Local Development Setup
1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Add your API key in `.env`:
   ```env
   GOOGLE_PLACES_API_KEY=your_actual_api_key_here
   ```
3. Start the local server (serves static files + `/api/place-image`):
   ```bash
   node server.js
   ```
4. Open [http://localhost:8080](http://localhost:8080).

### 3. Vercel Deployment Setup
1. Push this repository to GitHub and import it in [Vercel](https://vercel.com/new).
2. In your Vercel project, go to **Settings → Environment Variables**.
3. Add:
   - **Name:** `GOOGLE_PLACES_API_KEY`
   - **Value:** your Google Places API (New) key
   - **Environments:** Production, Preview, Development
4. Redeploy so `/api/place-image` picks up the environment variable.
