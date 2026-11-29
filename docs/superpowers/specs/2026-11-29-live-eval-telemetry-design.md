# Live Eval telemetry design

## Goal
Make the sequential BankSim Eval workflow observable while it runs, with clear status and comparable progress for every model candidate.

## Design
- Keep candidate execution sequential and leave the BankSim API contract unchanged.
- Persist a compact, secret-free telemetry snapshot on each candidate: current phase, phase start and last activity times, server status, simulation month, months remaining, model turns, tool calls, consecutive non-progress turns, and estimated cost when pricing is known.
- Persist a bounded series of progress samples. The Studio presents one candidate card per model, including queued models, an accessible month-progress bar, current phase, activity age, counters and estimated cost.
- Add a multi-series SVG graph of simulation months advanced by model turn under Run details. This uses the saved samples and has no external chart dependency.
- Keep prompt, transcript and provider credentials out of telemetry. Existing artifacts and deletion controls remain unchanged.

## Acceptance criteria
- Active Evals update candidate telemetry while the runner is working, including during a long provider wait.
- Multiple candidates remain visible together and clearly indicate which is running and which are queued.
- The graph and candidate cards update from persisted status and progress samples; historical runs remain readable.
- Existing sequential execution, API contracts and run controls are preserved.
