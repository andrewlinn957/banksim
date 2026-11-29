# Local Eval Studio Design

**Status:** Approved by Andrew on 2026-11-29; first implementation and packaged-CLI pipeline E2E complete. A private Tailscale VPS deployment is now also running; the browser-rendered page and private/public route boundary were verified.

## Goal

Let an owner define an Eval's prompt and free-form objectives, choose any number of model configurations, and run matched BankSim episodes from a local GUI without requiring a pre-agreed evaluation score.

## User decisions

- The Studio runs locally on the owner's desktop; the BankSim API may be hosted on the owner's VPS.
- Each candidate model may use its own supported provider configuration, endpoint, model ID and API-key environment-variable name.
- Prompt and objectives are authored for each Eval. Objectives are plain-language instructions, not a required scoring formula.
- The Studio must not invent a combined score, ranking or leaderboard. It may show BankSim's existing scenario score when the selected scenario provides one.
- Candidates in one Eval share the same BankSim scenario, seed, start date, horizon and server-assigned budgets. Candidate runs execute sequentially in the first version.

## Proposed architecture

`banksim-eval studio` starts a Node.js service bound only to loopback and serves a packaged browser UI. By default it is opened locally. It may also be reverse-proxied under a configured path and exact origin on a private Tailscale hub. The Studio backend calls the remote BankSim admin API to discover scenarios, create one independent run per candidate and issue a run-scoped player credential. It then invokes the existing controlled evaluation runner for each candidate, sequentially. The remote API remains the authoritative simulator; the Studio is an owner-side experiment manager, not a second simulation service.

An authenticated same-origin UI API relays operations through the local backend. Admin and provider credentials are read from the local process environment. The browser UI never receives credential values. Each model request receives only the player protocol, the shared Eval prompt/objectives and that run's registered player tools. The admin token, other candidates' credentials, local files and arbitrary network or shell access are not exposed to the model.

Because the current run-creation API requires the exact served `engineVersion`, the BankSim API will expose a small admin-only runtime-info response containing the release identifier and relevant configured limits. The Studio will use this response rather than guessing or asking the owner to copy a release string.

## Eval definition and run conditions

An Eval contains:

- A human-readable name.
- One prompt and an editable list of plain-language objectives. The exact combined instruction sent to every candidate is saved with the Eval and each attempt.
- A BankSim server URL, scenario choice (including sandbox when allowed), seed, start date, horizon and run budgets.
- One or more model candidates. Each candidate has a display label, supported adapter, provider base URL where applicable, explicit model ID, API-key environment-variable name and sampling options.

The Studio creates one separate BankSim run and one player token per candidate. Shared simulator settings are identical. Provider-specific settings remain candidate-specific. Run IDs, credential IDs, prompts, model responses, tool calls, usage and results are retained locally; credential secret values are never written to Eval files. API keys remain referenced by environment-variable name.

The first version runs candidates one at a time. A failed candidate retains its partial files and status, and later candidates still run. Existing resume and command-reconciliation behaviour is reused rather than reimplemented. Interrupted Evals can be resumed candidate by candidate.

## User interface

The primary surface is a compact three-stage workflow:

1. **Define:** name the Eval; enter the prompt and objectives; choose the BankSim endpoint, scenario, seed, start date, horizon and budgets.
2. **Candidates:** add/remove model rows and enter each candidate's supported provider/model settings. Secret inputs are environment-variable names only.
3. **Run and review:** launch the sequential batch, see per-candidate progress and terminal status, and open each transcript, player export and scenario evaluation report. A comparison view aligns available outcome data without imposing a score or rank.

The Studio also lists saved local Evals for later inspection/resume. Advanced provider sampling settings may be collapsed by default. The UI should follow the workspace preference for progressive disclosure and a calm, uncluttered working surface.

## Persistence and security

Eval definitions and run artifacts live in an owner-only directory on the host running the Studio, with restrictive directory/file permissions. The persisted definition contains secret environment-variable names but never values. The admin token is read from a configured environment variable and is never sent to the browser or model. Provider keys are resolved only in the Studio backend immediately before provider calls. Per-run player-token values are held in backend memory only, not written to Eval files. On resume after a Studio restart, the backend lists credentials for that Studio-owned run, revokes its old active player credentials, issues a fresh run-scoped token and resumes with the saved command state. This supports recovery without storing reusable player tokens in plaintext artifacts.

The server binds to `127.0.0.1`, validates the Host and Origin on state-changing routes, and uses a per-launch session token. A reverse-proxy deployment must set an exact allowed browser origin and base path; the proxy must remain private and must strip that prefix before forwarding to the loopback service. Never add the Studio to a public route allowlist. Remote BankSim access must use HTTPS; Tailscale membership and ACLs are the deployment-side access controls.

The Admin token can create runs and credentials, so the Studio must make clear which local environment variable it will use and fail closed if it is missing. Player tokens are unique per candidate run and are not shared between model requests.

## Result artifacts

Each Eval directory contains its definition, a manifest of candidate/run IDs and statuses, and one existing client-attempt directory per model. Per-run output keeps the exact prompt bytes/hash, transcript, client result, player export and, when available, `scenario-evaluation.json`. The manifest records candidate labels and requested/returned model identity, terminal reason, simulation step, model/tool counts and transcript gaps. It does not aggregate scenario scores across different scenarios or present a leaderboard.

All local experiment data is owner-held. The Studio does not upload transcripts or provider metadata to the BankSim server. Server-side audit joining remains an explicit operator action using the existing audit collector.

## Failure behaviour

- A BankSim connection, authentication, scenario or release mismatch prevents new runs and gives a specific recoverable error before any model call.
- A run creation or token issuance error is recorded against that candidate; the Studio does not pass an admin token to the model runner.
- Provider failure, budget exhaustion, interruption or server failure preserves the candidate's partial result and does not erase other candidates.
- If the local Studio restarts, it rotates the player credential for its own incomplete run before resuming; the run ID and durable command state remain unchanged. It must never revoke credentials for runs not owned by that saved Eval.
- No automatic retry creates a second BankSim run for an already-created candidate. Resume uses that run ID and the newly issued player credential.

## Verification strategy

- Unit tests cover Eval validation, prompt composition/hashing, model-specific environment-key resolution and safe persistence without secret values.
- API integration tests cover runtime-info access, scenario discovery, one run/token per candidate and identical shared run conditions.
- Orchestration tests use a local mock provider and test API to verify sequential execution, partial-failure retention and resume behaviour.
- A packaged clean-directory smoke test launches the Studio without a BankSim checkout and exercises an offline/mock Eval against a local test API.
- Existing server, client, audit replay and UI tests remain part of the repository verification suite. Playwright and Docker are developer/deployment verification only, not Studio runtime requirements.

## Non-goals

- Defining a universal model-evaluation outcome or objective formula.
- Automatic model ranking, reward aggregation, leaderboard or cross-scenario normalization.
- Multi-user collaboration, public deployment, or cloud storage of Eval files. A private, single-owner VPS deployment is supported when access is restricted to trusted tailnet users.
- Arbitrary shell, browser, filesystem, database or network tools for the evaluated model.
- Built-in adapters beyond the current OpenAI-compatible Chat Completions adapter and deterministic mock for this first version.
- Parallel model execution or repeated-seed statistical aggregation.

## Implementation boundary

The feature adds a local Studio and experiment orchestration around the existing evaluator. It should keep the evaluation-client package independently installable and must not add Docker or Playwright as runtime dependencies. API changes are limited to the minimum read-only admin runtime metadata needed to create valid runs from the local Studio.
