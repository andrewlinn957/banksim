# Run BankSim Eval Studio locally

Use a checkout of the evaluation release and Node.js 24.22.x. From the repository root, install both sets of locked dependencies once.

```sh
npm ci
npm --prefix evaluation-client ci
npm run eval:local
```

Open [Eval Studio](http://127.0.0.1:4179/). The launcher builds the client and game API, creates a temporary admin credential and checks the local runtime and scenarios before opening Studio. The API address should already show as connected. Both services listen on loopback. Use a trusted machine because local users can control Studio.

## First run without provider charges

1. In **New Eval**, enter a name and a task instruction such as “Check the evaluation workflow.” Add “Close one month” as a temporary objective.
2. Choose **Sandbox opening** and set the horizon to **1** month.
3. Open **Provider & sampling settings** and select **Deterministic mock** as the adapter. Enter `banksim-mock-v1` as the model ID.
4. Choose **Save and run Eval**. Check for `horizon_reached`, month 1, two model turns and five tool calls. Open **Historical runs** to inspect the transcript and player export.

The mock follows a fixed one-month script regardless of the prompt. A longer horizon will normally end with `model_finished`. For an automated check, run `npm run test:client:smoke`. This installs the packaged client in a temporary directory, executes a mock run, checks budget enforcement, reconciles a lost response and verifies a joined audit through replay.

## Set up a comparison

Set the provider key in the launching shell or secret manager before starting Studio. The default variable for OpenAI is `OPENAI_API_KEY`. Keep the key itself out of form fields. Use **OpenAI Responses API** with an explicit model ID, or choose Chat Completions for a compatible provider. Leave optional sampling and reasoning settings blank unless the model supports them.

The **Prompt construction** panel follows the initial message order: system instruction, opening briefing template, then task instruction and numbered objectives. Leave the first two fields at their defaults unless you want to customise the player protocol or opening context. Write your task in **Task instruction** and put the criteria you want the player to see in the objectives. **View prompt** previews those messages in order; expand **Full request payload (JSON)** to inspect the tools and model request. Keep any private grading criteria outside the prompt. Sandbox runs have no automatic score. A named scenario can supply its own BankSim score. Neither the prompt nor the objectives define an automatic ranking.

Use **+ Add model** for each candidate. Studio runs them sequentially with the same opening, scenario, seed, date, horizon and budgets. Compare terminal reasons and months completed before interpreting results. `model_finished` can mean the player stopped early. Token costs are estimates. Start with a small turn budget because a turn limit does not cap spend.

**Stop after current safe step** pauses the comparison. Wait for Studio to finish saving, then use **Resume unfinished candidates** to continue an interrupted attempt. A lost provider reply can leave a recorded gap. Replaying the simulation verifies the actions the server received and does not recover the missing reply.

## Storage and audit

Use Ctrl-C to shut down. The database and private artifacts persist under `~/.banksim-eval`. Set `BANKSIM_EVAL_HOME` to change the directory. For separate installations use distinct data directories and ports (`BANKSIM_LOCAL_API_PORT` and `BANKSIM_EVAL_STUDIO_PORT`). Keep the same API port, server build, Node version and lockfile when resuming. Finish or explicitly stop active runs before upgrading. If an upgrade is blocked, return to the previous release to finish those runs. Back up the data directory before upgrading. Older builds cannot read newly compressed checkpoint rows.

For a joined private audit, start the launcher with `BANKSIM_LOCAL_ADMIN_TOKEN` set to a fresh secret, for example with `export BANKSIM_LOCAL_ADMIN_TOKEN="$(openssl rand -hex 32)"`. You can restart with this variable after a run. In a second shell with the same secret, set `RUN_ID`, `EVAL_ID` and `CANDIDATE_ID` from the Eval manifest and run the following commands.

```sh
home="${BANKSIM_EVAL_HOME:-$HOME/.banksim-eval}"
run="$home/evals/$EVAL_ID/artifacts/$CANDIDATE_ID/client-run/$RUN_ID"
BANKSIM_ADMIN_TOKEN="$BANKSIM_LOCAL_ADMIN_TOKEN" npm run audit:collect -- \
  "http://127.0.0.1:${BANKSIM_LOCAL_API_PORT:-3000}" "$RUN_ID" "$run" "$home/$RUN_ID.json.gz"
npm run audit:verify -- "$home/$RUN_ID.json.gz"
```

Check that verification succeeds, the client transcript is complete and replay matches the opening plus each monthly close. Keep the bundle private. It includes hidden simulation state. The collector uses monthly hashes, while the database retains full compressed checkpoints. Allow additional disk space for long runs because each stored snapshot includes prior history.

For a separate server or VPS, follow the [operator guide](operator-guide.md), [private Studio setup](private-studio-deployment.md) and [standalone client guide](client.md).
