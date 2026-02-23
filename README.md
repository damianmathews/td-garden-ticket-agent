# TD Garden Pulse (Standalone)

Always-on ticket opportunity engine for TD Garden with recommendation scoring, source-health diagnostics, and configurable alerting.

## Core functionality
- Autonomous scans on cron (`RUN_EVERY_MINUTES`, default 2).
- Event intelligence layer:
  - cross-source grouping by market event
  - all-in price normalization (fee multipliers)
  - confidence scoring (coverage + pricing completeness + freshness)
  - recommendation output (`WALK_NOW`, `WATCH_CLOSELY`, `PLAN_ENTRY`, `MONITOR`, `WAIT`)
- Live strategy control from UI (presets + thresholds).
- Alert channels:
  - webhook
  - optional SMS (Twilio)
- Source-health visibility (configured/ok/error/count).
- Web-search and page-scrape fallback per event across Ticketmaster/StubHub/TickPick/SeatGeek/Vivid Seats (best-effort links + extracted prices).
- Click any event row in the dashboard to open the per-platform comparison card.

## Quick start

```bash
cd /Users/damianmathews/Documents/New\ project/td-garden-ticket-agent
cp .env.example .env
npm install
npx playwright install chromium
npm run start
```

Open [http://localhost:8787](http://localhost:8787).

## Minimum setup
At least one event source must be configured:
- `TICKETMASTER_API_KEY` or
- feed URLs (`STUBHUB_FEED_URL`, `TICKPICK_FEED_URL`, `CUSTOM_FEED_URLS`)

Optional:
- `SEATGEEK_CLIENT_ID` for official SeatGeek event feed enrichment.

## If UI looks stale
If you still see older labels/UI, you are running an older process.

```bash
lsof -ti :8787 | xargs -r kill
cd /Users/damianmathews/Documents/New\\ project/td-garden-ticket-agent
npm run start
```

## Feed format for custom platforms
Each feed URL should return an array of normalized items:

```json
[
  {
    "platform": "stubhub",
    "eventId": "abc123",
    "title": "Boston Celtics vs Brooklyn Nets",
    "startsAtIso": "2026-02-27T00:30:00Z",
    "url": "https://example.com/listing",
    "minPrice": 74.5,
    "currency": "USD",
    "venue": "TD Garden",
    "feesIncluded": false,
    "listingCount": 391
  }
]
```

Reference sample:
- `/Users/damianmathews/Documents/New project/td-garden-ticket-agent/examples/custom-feed.example.json`

## API endpoints
- `GET /api/health`
- `GET /api/state`
- `GET /api/dashboard`
- `GET /api/settings`
- `POST /api/settings`
- `POST /api/run`
- `POST /api/test-alert`
- `POST /api/enrich-event`
- `GET /api/capabilities`

## Environment reference
See `.env.example` for complete options:
- monitoring window and cadence
- strategy thresholds
- fee multiplier model
- provider credentials
- alert channels
- web-search fallback toggles (`ENABLE_WEB_SEARCH_FALLBACK`, `WEB_SEARCH_MAX_EVENTS`, `WEB_SEARCH_CACHE_MINUTES`)
- browser scraping fallback (`ENABLE_BROWSER_SCRAPER`, `BROWSER_SCRAPER_TIMEOUT_MS`, `BROWSER_SCRAPER_HEADLESS`)

When a platform blocks bot scraping for a run, the dashboard marks that platform price as an explicit estimate derived from current market prices so comparison tables remain actionable.

## Practical limits
Full listing-level parity across all marketplaces still depends on provider access and marketplace terms. This app is built to maximize functionality with available feeds and make coverage quality explicit in the UI.
