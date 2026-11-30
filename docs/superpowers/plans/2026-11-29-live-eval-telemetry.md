# Live Eval telemetry implementation plan

> **For agentic workers:** Implement the steps in order; preserve the existing sequential runner and private Studio deployment boundary.

**Goal:** Show useful live progress and model status in Run details.

**Architecture:** The Studio orchestrator samples the in-process EvaluationRunner state and persists a bounded, non-sensitive telemetry snapshot in each candidate manifest. Existing history and Eval endpoints expose that state; the client renders a candidate comparison view and dependency-free SVG progress chart.

**Tech Stack:** TypeScript, existing Studio JSON persistence, inline HTML/CSS/SVG.

**User decisions (already made):** Candidate executions remain sequential; display multiple model candidates together for easy tracking.

---

### Task 1: Capture candidate telemetry

**Files:** `evaluation-client/src/studio/types.ts`, `evaluation-client/src/studio/orchestrator.ts`, `evaluation-client/src/studio/persistence.ts`

**Acceptance criteria:** Candidate phase, activity timestamps, BankSim step/months remaining, model turns, tool calls, no-progress count and estimated cost are persisted; progress samples are bounded; history exposes the current snapshot; execution order is unchanged.

**Verify:** Run the client TypeScript typecheck and build. Do not launch a model Eval as part of implementation.

### Task 2: Present live status and progress

**Files:** `evaluation-client/src/studio/ui.ts`

**Acceptance criteria:** Run details shows all candidates, queued/running/completed/failed status, progress bars, phase and activity age, counters, estimated cost, and a labelled SVG graph of simulation months by model turn. Existing artifact links and run controls remain available.

**Verify:** Build the client and inspect the served page; no automated tests or model Eval are run for this change.

### Task 3: Deploy privately and record evidence

**Files:** VPS installation under `/opt/banksim-eval-studio/evaluation-client/dist`; receipt under `state/openclaw/receipts/`.

**Acceptance criteria:** Keep the existing Tailscale-only route and Eval data directory untouched; restart only the Studio service; confirm the service and private route respond.
