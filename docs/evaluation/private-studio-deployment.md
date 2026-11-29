# Private Eval Studio deployment

The Eval Studio can run on an owner's VPS behind a Tailscale-only homepage route. It remains bound to loopback; Caddy strips `/banksim-eval` and proxies to `127.0.0.1:4179`. Do not add this route to a public Caddy/Cloudflare allowlist.

## Security and data location

This is a single-owner admin tool. Anyone who can reach the Tailscale route can use the Studio, consume configured provider keys, create BankSim runs and read its saved Eval definitions, transcripts and exports. Restrict tailnet membership/ACLs accordingly. The VPS process environment holds the BankSim admin token and provider keys; Eval definitions and results are stored under `/var/lib/banksim-eval-studio/evals`. Secrets are not sent to the page or written to Eval files. Use HTTPS for the BankSim API and provider endpoints. Tailscale encrypts the private browser-to-VPS hop.

## Runtime configuration

The systemd unit is `deploy/banksim-eval-studio.service`. It runs as the unprivileged `banksim-eval` user, binds to `127.0.0.1:4179`, and serves the configured `/banksim-eval` prefix. The environment file is `/etc/banksim-eval-studio.env`, owned by `root:banksim-eval` with mode `0640`; add `BANKSIM_ADMIN_TOKEN` and the model key environment variables referenced in candidate definitions. The “Load GPT model list” control calls the configured provider’s `/models` endpoint from the VPS, so its key variable must be set on the Studio host. The list is limited to models visible to that API key; model IDs may still differ in support for Chat Completions function tools or reasoning-effort settings. Never put secret values in Eval definitions or the repository.

The reverse-proxy configuration must:

1. exist only inside the private Tailscale-bound Caddy site;
2. redirect `/banksim-eval` to `/banksim-eval/`;
3. strip `/banksim-eval` before proxying to `127.0.0.1:4179`;
4. set the upstream `Host` to `127.0.0.1:4179`;
5. match `BANKSIM_EVAL_STUDIO_ORIGIN` exactly (currently the private hub origin).

After changing the Caddy configuration, run `caddy validate --config /etc/caddy/Caddyfile` before restarting Caddy. The main Caddyfile has `admin off`, so `systemctl reload caddy` cannot apply changes; use a validated `systemctl restart caddy` instead.

## Update and recovery

Build the CLI with `npm run client:build`, then copy the complete contents of `evaluation-client/dist/` to `/opt/banksim-eval-studio/evaluation-client/dist/` and restart `banksim-eval-studio.service`. The recursive copy is required because Studio modules are in `dist/studio/`. Data under `/var/lib/banksim-eval-studio` is separate from code updates and should not be deleted during an update.

Check service status with `systemctl is-active banksim-eval-studio.service`; inspect logs with `journalctl -u banksim-eval-studio.service -n 80 --no-pager`. Test the private route at `http://vmi3225794.tail5a515c.ts.net/banksim-eval/` and confirm the public route remains absent. To roll back the VPS homepage proxy, restore the pre-change `/etc/caddy/Caddyfile` backup and restart Caddy after validation; disable the Studio service with `systemctl disable --now banksim-eval-studio.service` if needed.

A running Studio does not imply a BankSim API is deployed on the same VPS. Enter a reachable BankSim admin API URL in the page. The admin token and each selected provider key must be present in the service environment before running an Eval.
