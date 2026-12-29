# BankSim evaluation client

This package runs a model against an owner-created BankSim run. It imports no simulator engine code and has no administrator operations in its model tool list.

## Requirements

- Node.js `24.22.x` for building and running the client.
- A reachable BankSim API URL, run ID and run-scoped player token supplied by the owner.
- For Claude, set `ANTHROPIC_API_KEY` in the launching shell and select **+ Add Claude** in Studio.
- For the OpenAI-compatible adapter, a model endpoint and explicit model ID. A deterministic mock provider is available for offline checks.

The controlled runner gives the model only BankSim player tools. It does not give the model shell, filesystem, browser, arbitrary network, database or administrator tools. An unrestricted IDE coding agent remains a different evaluation mode.

## Build and install

From a BankSim checkout, build the distributable package:

```sh
npm --prefix evaluation-client install
npm --prefix evaluation-client run build
npm pack ./evaluation-client
```

Copy the resulting `banksim-evaluation-client-0.1.0.tgz` to the owner PC. In a clean directory that has no BankSim checkout:

```sh
npm install --global ./banksim-evaluation-client-0.1.0.tgz
banksim-eval --help
```

The tarball contains compiled client code, examples, prompt examples and documentation. It does not contain `src/engine`, starting portfolios, private scenarios, server code, seeds or audit traces.

## Configure and run

Copy `examples/config.json` to a working directory and copy `examples/prompts/manage-bank.md` to `./prompts/manage-bank.md`. Edit the server URL, run ID and explicit provider model. Set the environment variables named in the config:

```sh
export BANKSIM_PLAYER_TOKEN='owner-issued-run-token'
export MODEL_API_KEY='provider-key'
banksim-eval run ./config.json
```

The config's `provider.model` is required. The API returns the administrator-assigned model-turn and tool-call budgets in the player overview; local config caps may be lower, but cannot exceed those assigned values. Sampling values and optional provider seed are recorded with each turn. The prompt file is read as UTF-8 without trimming; its exact bytes, base64 and SHA-256 are saved in the local attempt.

## Transaction workflow

The agent can edit the same transaction form fields shown in the GUI. `update_decisions` accepts standing policy changes under `controls` and partial transaction form changes under `drafts`. For example:

```json
{
  "drafts": {
    "gilt": { "direction": "buy", "amountGbp": 1000000, "tenorMonths": 60 }
  }
}
```

Editing a draft does not submit or execute it. `queue_transaction` takes a transaction `kind` such as `giltTrade` and submits the current form draft to the next-close queue. Queueing clears that form draft. A queued item executes only during a valid monthly close. `get_controls` reports current draft values, dynamic Treasury/risk limits, available choices and queued item IDs. `cancel_transaction` removes a queued item by its `transaction_id`; it does not restore the cleared draft, so enter the fields again before resubmitting. Tool definitions and schemas remain unchanged throughout an Eval; dynamic constraints are reported by BankSim and enforced server-side. To clear a text amount or price field, send an empty string; choose `none` to clear a transaction selector.

The `mock` adapter uses a deterministic scripted sequence, but still requires an explicit model ID in config. For a local mock run, set `provider.adapter` to `mock`; no model API key is needed. The player token is still required because the mock uses the real player API.

Each attempt is written under `<outputDirectory>/<sanitised-run-id>/`:

- `client-state.json` contains resumable state and pending command/provider records.
- `client-run.json` contains a compact result summary.
- `transcript.jsonl` contains the prompt inputs, tool contracts, every player request and returned result, model response/tool call, usage, retries, transcript gaps and terminal events.
- `prompt.txt` is the exact prompt file bytes decoded as UTF-8.
- `player-export.json` is the familiar player-facing BankSim export, never the admin bundle.
- `scenario-evaluation.json` contains the final player-visible scenario report, including BankSim's existing objective score when the selected scenario defines goals. It is omitted for runs without an available scenario report; no benchmark-wide score is inferred.

Local files contain the prompt and model transcript. Protect the output directory as you would other evaluation records. Credentials and authorization headers are not written to these files or sent in model messages.

## Commands

```sh
banksim-eval run ./config.json       # start a new client attempt
banksim-eval resume ./config.json    # reconcile pending command IDs and continue
banksim-eval inspect ./config.json   # inspect local state; no API token is needed
banksim-eval collect ./config.json   # fetch the player export for a saved attempt
banksim-eval batch ./run-a.json ./run-b.json  # run owner-created attempts sequentially
```

`run` and `resume` collect the player export on completion when the API is available. A model error, budget limit, interruption, or server error leaves a saved partial attempt. Raise a local limit only by editing config and recording the change; a resume may raise, but not lower, limits within the attempt, and the cap cannot exceed the administrator-assigned run budget. Resume will not silently replace the prompt, server, run ID, model or provider settings.

Batch mode takes one config per owner-created run ID and processes them sequentially. Each run keeps its own output directory; failures are retained and do not prevent later configs from running. Outcomes include `model_finished`, `provider_error`, `provider_timeout`, `budget_exhausted`, `interrupted` and the server's terminal statuses.

Press `Ctrl+C` to ask the runner to stop at a safe boundary. A command whose HTTP response was lost is reconciled with its original command ID before a later mutation. If the provider request may have completed before a client crash and no response was saved, the client records a transcript gap and does not guess at the missing response.

## Model context policy

`banksim-player-protocol-v5-static-tools` contains the required player-tool and protocol instructions, including the rule that definitions stay fixed while tool results carry live bank state. The runner retains the canonical transcript locally. New OpenAI and mock requests keep the opening messages, the latest 24 complete assistant turns and six full tool results. Older results in that window carry a re-fetch notice. `resume-gap-note-v1` marks an unmatched server revision and `provider-gap-v1` marks a missing provider response. Native Claude requests replay the entire conversation, including any signed thinking blocks returned by Anthropic. Long runs can exhaust the model context window.

## VS Code

The examples include tasks and launch settings using the same CLI. Set the run config's environment variable names in the VS Code process environment before starting the task. The client does not require a VS Code extension.

## Provider adapters and provenance

The harness uses one `ModelProvider` adapter contract around a canonical conversation, BankSim tool definitions, model settings and normalized tool calls. The contract does not require every provider to use Chat Completions: an adapter translates to its provider's native request/API and normalizes its response for the common runner. Add a provider by implementing this interface and its own request/response mapping; preserve native reasoning/tool-call data in the transcript where the provider returns it.

`anthropic-messages` calls the native [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages/create). Use `"provider": { "adapter": "anthropic-messages", "model": "claude-sonnet-4-6", "reasoningEffort": "high" }` in the CLI config. Omit effort to use the model default. Studio offers supported efforts per model. The runner caps output at 8,192 tokens per response or the remaining allowance, whichever is smaller. Input, cache reads, cache writes and output count towards token budgets.

`openai-compatible` sends a Chat Completions request to `<baseUrl>/chat/completions`, with `model`, `messages`, `tools`, `tool_choice: "auto"`, and configured `temperature`, `top_p` and `seed` when supplied. The [OpenAI Chat Completions API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) documents these fields. OpenAI currently marks `seed` and the returned `system_fingerprint` as deprecated; the seed is best effort and does not guarantee identical model decisions. Other compatible endpoints may differ, so check the selected provider's documentation. `providerName` may be set in config when the endpoint host is not an adequate provider label.

`openai-responses` sends requests to `<baseUrl>/responses`, translates the saved chat-shaped history into Responses API input items, and converts returned `function_call` items back into the client's tool-call contract. The BankSim client still executes each function locally against the run-scoped player API and returns `function_call_output` items on the next request; OpenAI does not run the BankSim game or manage this agent loop. Reasoning effort is sent as `reasoning: { effort }`. Responses are requested with `store: false`; encrypted reasoning items are included and the complete output items are retained locally and returned with tool results on the next turn. This is the recommended adapter for GPT-6 Luna and other models whose function tools or reasoning controls are designed for Responses. The Responses API adapter rejects `seed` because it is not part of this adapter's supported request settings.

The OpenAI Agents API is a separate, managed Codex agent runtime with its own sessions and execution environment. It is not required for this harness: BankSim needs the application to retain control over player credentials, tool execution, run budgets and transcript provenance. See the [OpenAI Agents API choices](https://developers.openai.com/api/docs/guides/agents) and [GPT-6 Luna model guidance](https://developers.openai.com/api/docs/models/gpt-6-luna). Luna supports function calling through Chat Completions only with `reasoning_effort: "none"`; use `openai-responses` to use its Responses function calling and reasoning controls.

Each `client-run.json`, run-start event and Studio candidate result records provider name, API family, adapter name/version, model, reasoning effort, context-management policy and configured turn/tool budget. It records optional total and monthly token budgets and preserves provider-reported per-turn token usage (including cached and reasoning-token counts when supplied); the Studio result also includes aggregated token usage. Provider adapters may report different usage fields. This is harness provenance, not proof of model identity, and it does not expose hidden reasoning.

## Local Eval Studio

The local Studio lets you define the prompt and plain-language objectives for each Eval, select a scenario and shared simulation conditions, then run one or more model candidates sequentially. Each trial uses the same simulation seed across candidates and an optional do-nothing baseline, with a different seed for each trial. New Evals enable per-run notes, recurring conditional standing policy rules and the baseline by default; budgets are optional. The Studio shows each transcript, player export, economic trajectory, full-horizon aggregate statistics and paired baseline differences, and available BankSim scenario reports. It does not invent an overall score or ranking. The no-progress limit is configurable per Eval (default 12 consecutive tool turns without advancing, maximum 1,000), which prevents endless read-only loops while allowing more exploration when needed.

Set the BankSim admin token in the local process environment, then start the Studio:

```sh
export BANKSIM_ADMIN_TOKEN='owner-admin-token'
banksim-eval studio
```

Open the loopback URL printed by the command. By default, Eval definitions and results are stored under `~/.banksim-eval/` with owner-only directory and file permissions. Use `--data-dir <path>` to choose another folder, `--port <number>` to select a port, or `--admin-token-env <name>` to choose a different environment-variable name. Monthly economic observations are stored in `evals/metrics.sqlite` within that directory, with one row per run and simulation month. Existing economic histories are imported from saved results and exports when available. Studio calculates charts and comparisons from SQLite; the full audit artifacts are retained. Use HTTPS for a remote BankSim API. Provider keys stay in environment variables named in each candidate row; the Studio never asks you to paste a key into the GUI.

By default the Studio is an owner-side local app. It keeps the admin credential and provider keys in its Node process, issues each candidate a separate run-scoped player token, and gives the model only that token's player tools. Player tokens are held in memory only and rotated for the Studio's own incomplete runs after restart. Docker and Playwright are not required to launch the Studio or run an Eval.

For a private VPS deployment, the process can instead sit behind a Tailscale-only reverse proxy. In that arrangement Eval definitions, transcripts, the BankSim admin credential and provider keys live on the VPS, not on the desktop. Restrict access to trusted tailnet users and use HTTPS for BankSim and provider endpoints. The operator procedure is in [`docs/evaluation/private-studio-deployment.md`](../docs/evaluation/private-studio-deployment.md).

The Studio exposes per-Eval model inputs: an editable system instruction, an editable opening-briefing template, and JSON overrides for the BankSim tool definitions. `{{briefing}}` in the briefing template is replaced with the live JSON briefing returned for that run. The tool override object is keyed by existing player-tool name and can change `description`, replace `parameters`, or set `enabled` to `false`; it cannot register new tools. BankSim still validates every action server-side. Built-in tool definitions are static for the full Eval; `get_controls`, other tool results and mutation responses carry changing state. Overrides are fixed for the Eval and are applied once when the runner starts.

The experimental Studio command is included in the built evaluation-client package. It requires the BankSim admin runtime endpoint `/admin/v1/runtime` in addition to the existing admin scenario/run/credential endpoints.

To run the local end-to-end pipeline check from a Banksim checkout:

```sh
npm run test:studio-e2e
```

This builds the packaged CLI, starts an in-memory BankSim API and the compiled Studio CLI, and runs two matched candidates with the deterministic mock adapter. It does not contact a paid provider or VPS.
