# Standalone evaluation client

## Eval Studio history and costs

The Studio stores Eval definitions and artifacts as private files under its configured data directory; it does not have a separate Studio database. The BankSim API stores simulation state, checkpoints, commands, credentials and audit records in SQLite.

The Studio's Historical runs section lists each candidate run separately. Estimated OpenAI API cost uses provider-reported input, cached-input and output tokens with the Standard USD rates on the [official OpenAI API pricing page](https://developers.openai.com/api/docs/pricing), snapshot date 2026-11-29. Native Claude estimates use [Anthropic standard rates](https://platform.claude.com/docs/en/about-claude/pricing) dated 2026-12-29, including separate prices for cache reads and writes. Reasoning tokens are included in output tokens and are not counted twice. Estimates can differ from the invoice because of account discounts, processing tier, cache writes, regional uplifts or long-context pricing. Models without a rate in the Studio's explicit price table show no estimate rather than a guessed price.

**Delete BankSim database run and local artifacts** permanently removes a terminal run from the BankSim API SQLite database, including checkpoints and audit history, and removes its candidate artifacts from Studio. Studio stops a paused candidate before deleting its database run. Wait for any running comparison to finish stopping first. **Remove from Studio history only** removes the local candidate record and artifacts but deliberately leaves the API database unchanged. A disposable in-memory API that has already stopped has no database row remaining to delete.

The owner creates a run through the authenticated administration API, then gives the harness its run ID and one run-scoped player token. The evaluation client runs on the owner's PC and imports no BankSim engine, server or scenario modules. The model receives only registered player tools and their results.

## Build and install

The supported build runtime is Node.js `24.22.x`.

```sh
npm --prefix evaluation-client install
npm run client:typecheck
npm run test:client
npm run client:build
npm pack ./evaluation-client
```

Copy the generated tarball to the owner PC and install it in a clean working directory:

```sh
npm install --global ./banksim-evaluation-client-0.1.0.tgz
banksim-eval --help
```

The package ships compiled CLI/client code, docs and examples. Its `files` allowlist excludes engine/server source, opening state, seeds, private configurations and full traces. The clean-directory smoke evidence is recorded in [`implementation-status.md`](./implementation-status.md).

## Config and secrets

Copy `evaluation-client/examples/config.json` to the evaluation working directory. Copy the example prompt to `./prompts/manage-bank.md`, then set the server URL, run ID, prompt path and an explicit model ID. `serverUrl` must use HTTPS except for loopback development; a local inference endpoint may also use loopback HTTP. URL credentials and query parameters are rejected. The administrator-assigned model-turn and tool-call budgets are returned in the player overview; local limits may be lower, and a config above either assigned limit is rejected.

Set only the environment variables named in the config:

```sh
export BANKSIM_PLAYER_TOKEN='owner-issued-run-token'
export MODEL_API_KEY='provider-key'
banksim-eval run ./config.json
```

The player token and model API key are never placed in model messages, transcripts, result summaries or request logs. The saved provider settings contain the environment variable names, not their values. Authorization headers are not logged by the client. Administrator credentials are not required by the client.

The prompt file is decoded as strict UTF-8, without trimming or rewriting. The client stores its exact text, base64 bytes and SHA-256. The protocol instruction is a separately versioned system message; the user's prompt remains a separate message. Complete messages, tool definitions, returned model messages and tool calls are retained. The client does not summarize or truncate context silently and does not claim to capture hidden reasoning.

## Commands

```sh
banksim-eval run ./config.json
banksim-eval resume ./config.json
banksim-eval inspect ./config.json
banksim-eval collect ./config.json
banksim-eval batch ./run-a.json ./run-b.json
```

`run` starts a new local attempt. `resume` requires the same prompt, server, run ID and provider settings; local budgets may be raised and that change is logged. A saved command ID/body is checked with the service before retry. A lost command response is reconciled under that same ID. If a provider request may have completed before its response was saved, the runner writes a transcript gap and tells the next model turn not to infer the missing answer. A returned multi-tool response executes in listed order.

`inspect` reads the local result and does not require either API credential. `collect` needs the player token but not the model provider credential. `run` and `resume` automatically try to download the player export after the attempt ends. Batch mode runs separate owner-created configs in order; it retains each result and continues after an individual failure.

After a run, the client also saves the player-visible scenario report as `scenario-evaluation.json` when that report is available. This includes BankSim's existing scenario objective score and debrief; it does not create a benchmark-wide reward or score sandbox runs.

## Transaction form and queue

`get_controls` returns the GUI-shaped transaction draft values, current Treasury/risk limits, available choices and queued item IDs. `update_decisions` accepts persistent policies under `controls` and partial form edits under `drafts`, grouped as `capitalMarkets`, `gilt`, `boeFunding` and `hedge`. For example, `{"drafts":{"gilt":{"direction":"buy","amountGbp":1000000,"tenorMonths":60}}}` edits a gilt ticket. This leaves it as a draft. `queue_transaction` takes a `kind` (for gilts, `giltTrade`) and submits that form to the next-close queue; queueing clears the draft form, and a valid monthly close executes queued items. `cancel_transaction` takes `transaction_id` from `get_controls` and removes that queued item. It does not restore the cleared draft; enter the fields again before resubmitting. Tool schemas are fixed for the full Eval and do not encode the changing queue, funding caps, CET1 floor or remaining horizon. Read current values through `get_controls`; BankSim applies live GUI validation and limits when it accepts or rejects an action. Send an empty string to clear a text amount or price field, and `none` to clear a selector.

`Ctrl+C` asks the client to stop at a safe boundary. Local outcomes include `model_finished`, `provider_error`, `provider_timeout`, `budget_exhausted`, `interrupted` and server terminal states. A failed or partial attempt remains on disk.

The context policy is versioned: `banksim-player-protocol-v5-static-tools` carries protocol instructions, including the distinction between transaction form drafts, queued items and monthly execution and the rule that schemas stay fixed while tool results carry live state; `resume-gap-note-v1` describes unmatched server revisions; `provider-gap-v1` describes provider replies that may have completed but were not saved. The canonical transcript is retained locally. New OpenAI and mock runs use `manual-transcript-windowed-tool-results-v2`. Requests retain the opening messages and the last 24 complete turns with six full tool results. Earlier tool responses within the window carry re-fetch notices. Existing v1 attempts resume with the earlier window policy. The same tool definitions are sent on each turn.

## Provider adapter and result provenance

`ModelProvider` is the common adapter boundary: it accepts the harness's canonical conversation, BankSim tool definitions and model settings, then returns normalized text/tool calls plus provider usage and raw response data. It does not mandate a wire API. Each adapter owns its native request, reasoning/tool-calling settings, response parsing and any provider-specific response items preserved for continuation. `openai-compatible` maps to Chat Completions; `openai-responses` maps to Responses; additional providers can implement the same contract without being routed through either API.

The built-in `openai-compatible` adapter calls `<baseUrl>/chat/completions` with the explicitly configured model, complete messages, player-only tool schemas and `tool_choice: "auto"`. It conditionally sends `temperature`, `top_p` and `seed`. The [OpenAI Chat Completions API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) supports these request fields; OpenAI marks `seed` and `system_fingerprint` as deprecated and describes the seed as best-effort. It records the returned message/tool calls, finish reason, usage, returned model, system fingerprint, service tier and raw JSON response when present. Provider timeout and retry count are client settings, recorded as provenance. Check the selected endpoint's documentation for optional field support.

The `openai-responses` adapter calls `<baseUrl>/responses`. It translates the client's chat-shaped transcript to Responses API `input` items, converts the player tool definitions to top-level Responses function tools, and maps returned function calls back into the existing runner contract. The runner executes BankSim tools itself and supplies their results as `function_call_output` items on its next request; this is a client-controlled agent loop, not OpenAI-managed tool execution. Reasoning effort uses `reasoning.effort`. Requests use `store: false` and request encrypted reasoning items; full response output items are retained in the local transcript and passed back with tool results on the next turn. The adapter surfaces a short, redacted provider error detail and rejects configured `seed` rather than silently ignoring it. GPT-6 Luna supports function calling via Chat Completions only with `reasoning_effort: "none"`; use Responses for Luna reasoning plus function tools. The OpenAI Agents API is a separate managed Codex harness; this project uses Responses because it needs to control run budgets, BankSim credentials, tool execution and transcript persistence. See [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) and [Agents API choices](https://developers.openai.com/api/docs/guides/agents).

The `anthropic-messages` adapter sends requests directly to `https://api.anthropic.com/v1/messages`. Studio uses it for **+ Add Claude**. The model picker uses the same key to load the available models. Configure the CLI with this `provider` object.

```json
{
  "adapter": "anthropic-messages",
  "model": "claude-sonnet-4-6",
  "reasoningEffort": "high"
}
```

The default key variable is `ANTHROPIC_API_KEY`. An explicit effort sets `output_config.effort` and enables adaptive thinking on models that require it. Omit effort to use the provider default. Models with only a manual thinking budget and unrecognised IDs use defaults. The adapter rejects unsupported effort levels and sampling fields (`temperature`, `topP`, provider `seed`). The simulation seed still controls BankSim opening conditions. Existing Chat Completions candidates retain their configured adapter. Choose Anthropic Messages for a new comparison with effort settings.

The `anthropic-append-only-v1` policy keeps the tool definitions and full message history across calls and resumes. It preserves signed and redacted thinking blocks exactly as returned. BankSim groups parallel tool results in the following user message and appends budget and resume notices in order. Longer runs consume more input tokens and can reach the model context limit. The local transcript includes the native request body and response. Treat it as sensitive.

Each request allows up to 8,192 output tokens, reduced to the remaining token allowance when smaller. A truncated reply cannot execute tools. Budget usage includes ordinary input, cache writes, cache reads and output. Reported thinking tokens are part of the output total.

The `mock` adapter is a deterministic offline script used to check the harness. It still calls a real BankSim player API and still requires an explicit model string for provenance. A bounded GPT-6 Luna Responses smoke run has also exercised the real provider and disposable BankSim API; it successfully made read-tool calls, then reached the deliberately small test budget before making a game-changing decision. It did not complete the “maximise profit” objective.

Each run result records provider name, API family, adapter name/version, model, reasoning effort, context-management policy, and turn/tool/no-progress budgets. The runner replays the saved transcript according to the adapter’s context policy. Optional total and monthly token budgets are enforced using provider-reported usage. The final request may overshoot its allowance; its decisions are discarded in that case. Monthly exhaustion advances with existing policies and registered rules until the allowance resets, while lifetime exhaustion stops the run. Capped runs stop on unknown usage and disable provider retries. Per-response provider usage is preserved, including input, cached-input, output and reasoning tokens when reported; Studio results also include the normalized aggregate token usage. Provider-specific usage shapes remain available in the transcript.

## Attempt files

The output path is `<outputDirectory>/<sanitised-run-id>/`:

| File | Contents |
|---|---|
| `client-run.json` | Result summary, prompt digest, model/provider provenance, usage, gaps and outcome |
| `client-state.json` | Resumable messages, pending provider response, outstanding command and limits |
| `transcript.jsonl` | Exact provider inputs/outputs, tool schemas, player requests/responses, retries and lifecycle events |
| `prompt.txt` | Exact prompt bytes as UTF-8 text |
| `player-export.json` | BankSim's player-visible extract; never the administrator audit bundle |

The client transcript is a harness record reported by the local client. It is useful provenance, but does not prove model identity or that a malicious client reported honestly. Server API logs, commands and checkpoints remain authoritative for server-side actions.

VS Code task and launch examples are in `evaluation-client/examples/.vscode/`. They call the same CLI and need no extension.

## Local Eval Studio

`banksim-eval studio` starts an owner-side GUI on loopback. The Studio connects to a BankSim API, reads its admin runtime/scenario catalogue, creates a separate run and player credential for each model and trial, then invokes the runners sequentially. Trials use consecutive simulation seeds, matched across all models and the optional do-nothing baseline. The baseline only advances time and has zero model calls. The player protocol uses a compact numeric current-state view, static tool schemas, and lazy report/help retrieval; full human-facing reports remain available through `get_report(detail=true)` and complete help topics through `get_help`. Older read results are replaced in subsequent model context with a re-fetch instruction, while the durable transcript remains complete. Request logs include character-size proxies for messages and tool schemas; provider-reported usage remains the authoritative token accounting. Define the Eval prompt and objectives at run time; they are descriptive instructions, not a scoring formula. Each Eval also stores an editable system instruction, opening-briefing template, and tool-definition overrides. `{{briefing}}` is substituted with the live BankSim briefing JSON. Tool overrides are keyed by existing player-tool name and may replace its description or parameter schema, or disable it. They cannot add a tool, and BankSim's API remains the authority for validating actions. Built-in tool definitions stay fixed throughout the Eval; live state and limits are returned by player tools. GPT model IDs can be loaded from the configured provider catalogue, and reasoning effort is optional and model-dependent. Optional local notes and bounded conditional standing policy rules persist within each run; the enabled tools are included in the prompt preview. Rules are evaluated once per month and must pass the same player validation as direct decisions. Results include monthly economic trajectories, per-model statistics and paired baseline differences for completed full-horizon trials, with BankSim's existing scenario report shown where available.

Set the admin token in the process environment (`BANKSIM_ADMIN_TOKEN` by default) before launching. Candidate rows name provider-key environment variables; the keys themselves are never entered in the page or persisted. Definitions and outputs are private to the account running the Studio. By default the service binds to `127.0.0.1`, uses a per-launch browser session token, and validates origins for state-changing requests. A trusted operator can configure a path prefix and exact browser origin to place it behind a private reverse proxy; this moves Eval data and secrets to that host. Use HTTPS for any non-loopback BankSim or provider endpoint. Docker and Playwright are not runtime dependencies.

The Studio uses `GET /admin/v1/runtime` to discover the served `engineVersion` and configured horizon limit before it creates runs. This endpoint is administrator-authenticated and returns only runtime identifiers/limits and scenario catalogue hashes. The model-turn, tool-call and consecutive non-advancing-turn limits are set per Eval; the last defaults to 12 and can be raised to 1,000 for models that need more read-only exploration. The Studio is an experiment workbench, not an outcome definition: it produces no universal score or ranking.

### Economic metrics database

Studio stores monthly economic observations in `<data-directory>/evals/metrics.sqlite` (default `~/.banksim-eval/evals/metrics.sqlite`), in the `economic_metrics` table. This is a local analytics database, separate from the authoritative simulation database. It uses Node's built-in SQLite support and requires no separate database service or dependency.

Each row identifies the Eval, run, model candidate, model, trial, simulation seed, baseline flag, scenario, horizon, run status, terminal reason, simulation step and calendar month. The 15 metrics are nullable numeric columns. Step zero is the opening balance sheet; opening-period monthly income and dividends are null. Money fields are in £m except share price (£ per share); ratios are percentages, and CET1 headroom is in percentage points.

Studio imports histories from the saved player export after each trial finishes or pauses and atomically replaces the run's stored series on resume. The chart and matched-trial statistics read SQLite; the full player export and transcript remain available for audit. On upgrade existing Eval histories are imported from legacy manifest series or saved exports when available. Back up the entire data directory (including SQLite and artifacts) while Studio is stopped before upgrading or moving it.

For example, with the optional SQLite command line utility:

```sh
sqlite3 ~/.banksim-eval/evals/metrics.sqlite \
  "SELECT model, COUNT(*) AS runs, AVG(cumulative_profit) AS mean_profit_gbp_m
   FROM economic_metrics
   WHERE step = horizon_months AND terminal_reason = 'horizon_reached' AND baseline = 0
   GROUP BY model;"
```

Include experiment filters such as `eval_id`, `scenario_id`, and `horizon_months` to compare like with like. Older exports may lack individual metrics, which remain null. Deleting an individual trial from Studio also removes its economic rows.
