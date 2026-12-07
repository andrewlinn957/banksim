# Replay save compatibility

Public saves now prefer a verified seed/decision journal. New games record sparse form changes; older saves and sessions without a complete sparse diary use the accepted actions. If exact reconstruction cannot be established, the writer retains the existing compact snapshot format. Browser transactions commit the journal or fallback snapshot atomically; no full historical snapshot is retained for a successful replay save. Portable save codes use the same envelope and remain opaque to the storage service.

Each replay stores the version, seed, scenario, start date, current pending controls, supplemental UI events, and SHA-256 state hashes. The writer checks regenerated monthly reporting records, snapshots, derived events, attribution and the final live state. The reader verifies each monthly hash before exposing the restored session. Existing v1 browser strings and original/compact gzip snapshots are still readable.

## Engine changes and deployments

`src/application/replayEngineArchives.ts` maps trusted engine IDs to immutable Git commits. The production build bundles the complete dependency graph of each registered engine into `dist/replay-engines/`. It verifies that the current engine dependency files match the active pin and smoke-tests the actual shipped bundle. This deliberately blocks deployment if simulation or replay dependencies change without a version update.

When modifying those dependencies, change the engine ID in the replay implementation, commit the implementation, then append its commit and file to the archive registry in a subsequent commit. Preserve old pins. Run the build, exact replay tests, legacy migration and browser tests. An old replay is restored by its original archived engine, then validated for use by the current application; if a mixed-version run cannot be reproduced by the active engine, subsequent saves fall back to the compact snapshot. Schema-breaking changes require an explicit migration before deploying.

The archive is loaded from the current site's trusted static assets, never a URL supplied by a save. No server change is needed. The public save service stores opaque gzip bytes with its existing limits and expiry.

Cold restoration replays the simulation in a worker. No persistent checkpoint is kept for the ordinary replay path, to keep browser storage small; incompatible sessions use the existing incremental snapshot storage. Real mobile-device performance still needs measurement.

## Portable numerical runtime

Public builds use the checked-in AssemblyScript 0.28.20 NativeMath WebAssembly module in `src/engine/portableMath.ts` for exponentiation and transcendental functions. It has no host math imports; the same bytes execute in Chromium, Firefox, WebKit and archived replay engines. The source wrapper is `scripts/portable-math.as.ts`; regenerate with `npm exec --yes --package assemblyscript@0.28.20 -- asc scripts/portable-math.as.ts --runtime stub --optimize --noAssert --outFile /tmp/banksim-portable-math.wasm`. The embedded binary is pinned as part of the engine version. The financial formulae and PRNG algorithms are unchanged; last-bit rounding can differ from native Math. The private evaluation/server engine retains native maths and its existing state hashes. Existing public games that cannot be reconstructed under portable maths keep lossless snapshot saves. See `docs/assemblyscript-LICENSE.txt`.
