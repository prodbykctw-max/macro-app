# macro-ai (Cloudflare Worker)

Runs MACRO's AI chat and custom meal plans. It holds the Claude API key, writes the instructions, and
passes the user's messages to Anthropic (`claude-haiku-5-5`). It does not store or log messages.

## Limits

- Spending stops at `MONTHLY_CAP_USD` (`wrangler.toml`, $2.50 per calendar month, UTC). The highest
  possible cost of a request is held before the call and the unused part is returned after it.
- 8 requests a minute per IP address. Only the sites in `ALLOWED_ORIGINS` are accepted.

## Endpoints

- `POST /ask` with `{"mode": "chat" | "plan", "context": {...}, "messages": [...]}` returns `{"ok": true, "reply": "..."}`.
- `GET /health` returns `{"ok": true, "ready": true}` once the key is set.

## Deploy

    npx wrangler deploy
    npx wrangler secret put ANTHROPIC_API_KEY

The app finds it at `https://macro-ai.prodbykctw.workers.dev` (`AI_URL` in `index.html`).

## Tests

    npm test
