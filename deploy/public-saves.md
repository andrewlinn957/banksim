# Public BankSim save codes

The browser game has one automatic local save in IndexedDB. The optional public save service issues immutable, randomly generated 100-bit codes (20 Crockford-style base32 characters plus the BS prefix). Codes are case-insensitive. Anyone who knows a code can retrieve that snapshot; no player account is required. Do not use these saves as authoritative evaluation records.

## Deploy on a separate service

1. On the VPS, check out the tested commit and run:
   `docker compose -f deploy/public-saves.compose.yaml up -d --build`
2. Configure a dedicated public HTTPS hostname on the VPS and reverse proxy it to `http://127.0.0.1:3001`. Expose only this service, never the evaluation service or its database. Set the proxy request-body limit to at least 8 MiB, add upstream request/time limits and rate limits, and ensure request bodies and save codes are not logged. The service also has a global per-connection-IP request limiter; behind a proxy this can be shared across clients, so tune the proxy rate limit with expected traffic.
3. Keep the public save volume separate from evaluation data. Confirm `GET /health` and verify CORS permits the exact Pages origin `https://andrewlinn957.github.io`.
4. Set the GitHub repository Actions variable `BANKSIM_SAVE_API_URL` to the public HTTPS origin (no endpoint suffix) and run the Pages deployment workflow. Local dev can set `VITE_BANKSIM_SAVE_API_URL` to a service that permits the dev origin.

## Behaviour and limits

- `POST /v1/saves`: gzipped versioned session bytes, application/octet-stream. Returns a code and expiry timestamp.
- `POST /v1/saves/load`: JSON with code. Returns immutable bytes, or 404 if not found or expired. POST avoids putting bearer codes in access-log URLs.
- Codes expire after 365 days. Creating another code makes another independent snapshot; loading a code does not extend expiry.
- Maximum 8 MiB compressed and 128 MiB expanded per online save; the browser enforces the expanded limit. The server never decompresses or executes player-controlled game data. It checks the stored SHA-256 digest on retrieval.
- Storage is capped at 5,000 records or 1 GiB of payloads. Expired records are removed when a new save is created. Capacity exhaustion rejects new saves; it does not delete unexpired saves.
- The public store has no evaluation tokens, private scenario mount or access to evaluation records. A save code is an unguessable bearer reference, not an authentication token tied to a player. CORS is not authentication; rate and storage limits are necessary for anonymous uploads.
- A save includes the original configuration and scenario and codec version. Future incompatible engine changes may require migration. Browser storage can be cleared or evicted, and a browser profile only retains one active autosave; use codes before replacing a game. Avoid playing multiple tabs of the same browser profile concurrently (last completed local write wins).
- Back up the public SQLite volume if retention guarantees are needed; monitor disk use and service availability. Public saves contain game data, not player account details. No service is deployed automatically by the Pages workflow.
