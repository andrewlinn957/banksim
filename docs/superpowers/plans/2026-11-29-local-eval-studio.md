# Local Eval Studio Implementation Plan

**Goal:** Build an owner-operated local GUI that defines an Eval prompt/objectives, provisions matched BankSim runs for N model candidates, executes them sequentially, and retains reviewable results without inventing an aggregate score.

**Architecture:** Add a `banksim-eval studio` command to the existing TypeScript CLI. It starts a loopback-only local server, serves a packaged lightweight UI, and coordinates the remote admin API and existing `EvaluationRunner`. Keep admin/provider credentials in the local process, issue one player credential per candidate, and persist only non-secret experiment metadata and artifacts.

**Tech Stack:** Node.js 24, TypeScript, existing Fastify BankSim server, existing evaluation-client provider/runner, packaged HTML/CSS/JavaScript UI.

**User decisions (already made):** Local desktop Studio connects to remote API (for example VPS); free-form prompt and objectives per Eval; no fixed outcome/score/ranking; any supported provider per candidate; same simulator conditions across candidates; sequential first release.

---

## File map

- `server/app.ts`: expose authenticated runtime metadata needed by run provisioning.
- `evaluation-client/src/cli.ts`: route `studio` command while preserving existing CLI commands.
- `evaluation-client/src/studio/`: local server, admin API client, Eval schema/persistence, orchestration and UI assets, each with a focused responsibility.
- `evaluation-client/src/studio/ui/`: packaged static UI assets; browser sends no credentials to providers or remote BankSim directly.
- `evaluation-client/README.md` and `docs/evaluation/client.md`: install, launch, configuration and security model.
- Existing uncommitted Docker, browser-verification and scenario-report changes are outside this plan and must not be staged with Studio work.

## Task 1: Runtime metadata and provisioning boundary

**Goal:** Let an authenticated Studio discover the served engine release, configured horizon/advance limits, and available scenarios without guessing server configuration.

**Files:** Modify `server/app.ts`; use the route and API test conventions in `server/app.test.ts`.

**Acceptance Criteria:**
- The admin-only runtime endpoint returns the exact `engineVersion`, configured `maxAdvanceMonths`, configured `maxHorizonMonths`, and scenario catalogue metadata.
- Unauthenticated requests receive the existing structured 401 response.
- No admin credential or private runtime environment values are included in the response.

**Verify:** `npm test -- server/app.test.ts` → API tests pass.

## Task 2: Local Eval definition and secure persistence

**Goal:** Represent validated Eval definitions and persist each Eval under a local owner-only directory without secret values or player tokens.

**Files:** Create focused modules under `evaluation-client/src/studio/` for types/validation, prompt composition, and persistence.

**Acceptance Criteria:**
- Definition supports a name, shared prompt, free-form objectives, shared server/scenario/seed/date/horizon/budgets, and one or more per-candidate adapter/model/endpoint/key-env-name/sampling configurations.
- Validation rejects invalid URLs, secret literals in URL fields, empty candidate lists, duplicate/invalid labels, invalid horizon/budgets and missing prompt/objectives.
- Prompt bytes and SHA-256 are composed deterministically and retained per attempt.
- Definition, manifest, and artifact directories use owner-only permissions; persistence never contains admin token, provider key values or player token values.

**Verify:** `npm run client:typecheck` → no TypeScript errors.

## Task 3: Admin API client and matched run creation

**Goal:** Discover runtime/scenarios, create one server run per candidate with identical simulator conditions, and issue each run a distinct scoped player token.

**Files:** Create `evaluation-client/src/studio/adminApi.ts` and the Studio orchestration module.

**Acceptance Criteria:**
- Admin credential is read from the named local environment variable and never returned to browser responses or written to disk.
- Each candidate receives a separate BankSim run, credential, output folder and client config; shared scenario, seed, date, horizon and limits are byte-for-byte equivalent.
- Remote API failures are attached to the affected candidate; later candidates continue where safe.
- Credential IDs are recorded for later rotation/revocation; raw token is memory-only.

**Verify:** `npm run client:typecheck` → no TypeScript errors.

## Task 4: Local loopback server and browser UI

**Goal:** Provide a compact local GUI for defining, launching, monitoring, inspecting and resuming Evals.

**Files:** Create `evaluation-client/src/studio/server.ts`, UI assets under `evaluation-client/src/studio/ui/`, and wire `studio` into `evaluation-client/src/cli.ts`.

**Acceptance Criteria:**
- Server binds to `127.0.0.1` only, validates host/origin on state-changing requests, and requires a per-launch UI session token.
- UI supports scenario discovery, Eval prompt/objective editor, shared run controls, dynamic candidate rows, sequential launch, candidate statuses, and opening transcript/export/scenario report artifacts.
- UI only sees non-secret metadata and local artifact paths/content explicitly requested for review; provider keys and admin/player tokens stay in the backend.
- The interface displays no combined score, ranking or leaderboard.

**Verify:** `npm run client:typecheck` → no TypeScript errors.

## Task 5: Recovery, docs and package readiness

**Goal:** Make interrupted Evals resumable and document the local/remote operating model.

**Files:** Modify `evaluation-client/src/studio/` recovery flow, `evaluation-client/src/cli.ts`, `evaluation-client/README.md`, and `docs/evaluation/client.md`.

**Acceptance Criteria:**
- Candidate statuses and existing run IDs survive restart; resume rotates only active credentials belonging to that saved Studio Eval before invoking the existing runner resume flow.
- Failed or interrupted candidates retain partial transcript/state; completed candidates are not rerun.
- Docs give exact launch command, required local environment variables, remote API HTTPS requirement, and clearly state Docker/Playwright are not runtime dependencies.
- Existing CLI commands remain supported; the evaluation-client package builds independently.

**Verify:** `npm run client:build` → package builds successfully.

---

## Review boundary

This plan deliberately defines orchestration infrastructure, not evaluation outcomes. Scenario scores may be shown as BankSim-provided outputs when present, but no new scoring formula, aggregate or ranking is introduced. Docker deployment and browser automation remain optional verification/developer tooling, not requirements to launch the Studio or run an Eval.
