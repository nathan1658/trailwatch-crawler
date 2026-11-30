# TrailWatch Records Crawler

Zero-dependency Python 3 crawler and open-source interactive hiking atlas to fetch all of your TrailWatch hiking/activity records from `https://www.trailwatch.hk/api/web` and explore them locally or on GitHub Pages.

**Live Public Atlas:** https://nathan1658.github.io/trailwatch-crawler/

> **Privacy note:** `.env` (login tokens) and `output/` (raw exports including account metadata) are gitignored and never committed. The published `data/` directory contains sanitized track records stripped of personal account identifiers (`email`, `facebookId`, `appleId`).

## Setup

1. Copy `.env.example` to `.env` (already configured if you provided tokens):
   ```bash
   cp .env.example .env
   chmod 600 .env
   ```
2. Fill in `TRAILWATCH_ACCESS_TOKEN`, `TRAILWATCH_REFRESH_TOKEN`, and `TRAILWATCH_CSRF_TOKEN` (or `TRAILWATCH_COOKIE`).

## Usage

```bash
python3 crawl.py
```

Incremental by default: records already cached in `output/records/{id}.json` and existing GPX files in `output/gpx/` are skipped on subsequent runs. When the short-lived 15-minute access JWT expires, `crawl.py` automatically refreshes it via `POST /api/web/auth/token/refresh` and updates `.env` atomically.

### Options

- `--output DIR`: Output directory (default: `output`)
- `--env FILE`: Path to `.env` file (default: `.env`)
- `--workers N`: Concurrent detail-fetch workers (default: `5`)
- `--force`: Re-fetch all records and regenerate GPX files
- `--no-gpx`: Skip GPX export
- `--download-media`: Also download `coverImage`, `trackImage`, and activity photos into `output/media/{id}/`
- `--limit N`: Process only the first `N` records (useful for testing)

## Output Structure

```text
output/
├── index.json            # Full paginated summary list from /records/route-activities
├── summary.csv           # Flat spreadsheet summary sorted newest-first
├── records/
│   └── {id}.json         # Full record payload including GPS tracks & metadata
├── gpx/
│   └── {YYYY-MM-DD}_{id}.gpx  # GPX 1.1 track files
└── media/                # Only created with --download-media
    └── {id}/
```

## Refreshing Credentials (When the 90-day Refresh Token Expires)

1. Open `https://www.trailwatch.hk/records` in your browser and sign in.
2. Open DevTools → **Network**, filter for `route-activities`, and copy:
   - The `Authorization: Bearer ...` token → `TRAILWATCH_ACCESS_TOKEN`
   - From the `Cookie` header (or Application → Cookies):
     - `user_refresh_token` → `TRAILWATCH_REFRESH_TOKEN`
     - `user_csrf_token` → `TRAILWATCH_CSRF_TOKEN`
3. Update `.env` and run `python3 crawl.py`.

## Interactive Local Map & Dashboard

Launch the local open-source map & analytics dashboard after crawling:

```bash
python3 serve.py --open
```

Then visit `http://127.0.0.1:8765`.

- **Open-source map layers**: OpenTopoMap (default), OpenStreetMap, OSM Dark, CyclOSM, OSM Humanitarian, ESRI World Topo, ESRI Imagery, plus toggleable Waymarked Hiking Trails overlay.
- **Map modes**: Color tracks by Year, District, Difficulty, or Ascent; toggle Overlap Density Heatmap (`h`), Trailheads, HK View, or Worldwide Bounds.
- **Explorer & Filters**: Search by title/date/district, filter by year, month, HK district, distance, ascent, difficulty, visibility, or current map viewport, and export filtered subsets as CSV or GeoJSON.
- **Hike Inspector & Replay**: Click any track to inspect its interactive SVG elevation & speed profile, synced map crosshair, start/finish/summit markers, GPX/JSON download, and variable-speed track replay (`Space`).
- **Analytics**: Interactive yearly/monthly bar charts, calendar activity heatmap, district breakdown, and clickable personal records.
- **Sync**: Click **Sync** in the header (local server only, or `POST /api/sync`) to run `crawl.py` and refresh the map without restarting the server.

## Updating the Public GitHub Pages Dataset

```bash
python3 crawl.py
python3 serve.py --export-public
git add data
git commit -m "Update hiking records"
git push
```
