# Lake Junaluska Meal Tickets (v2)

Cloudflare Worker + Durable Object (SQLite). Static app in `public/`.

## One-time setup (Cloudflare dashboard)
Workers & Pages -> this worker -> Settings -> Variables and Secrets -> add **secrets**:
- `STATION_PIN` - dining room staff (scan only)
- `MANAGER_PIN` - managers (groups, dashboard, undo anytime)

Until both exist the app stays locked. Never put PINs in this repo.

## Local development
`npm install`, create `.dev.vars` with `STATION_PIN=...` and `MANAGER_PIN=...`, then `npx wrangler dev`.
Tests: `npm test` (logic) and, with dev server running, `node test/integration.mjs`.

Meal time windows and dining rooms live in `public/decide.js`.
