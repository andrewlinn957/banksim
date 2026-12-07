import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, relative, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { REPLAY_ENGINE_ARCHIVES } from '../src/application/replayEngineArchives';
import { REPLAY_ENGINE_VERSION, createReplaySave } from '../src/application/replaySavePrototype';
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from '../src/application/playerSession';
import { canonicalBankStateHash } from '../src/application/sessionCodec';
import assert from 'node:assert/strict';

const root = process.cwd();
const output = resolve(root, 'dist/replay-engines');
mkdirSync(output, { recursive: true });
assert(Object.hasOwn(REPLAY_ENGINE_ARCHIVES, REPLAY_ENGINE_VERSION), 'Register the active replay engine before deploying');
for (const [version, archive] of Object.entries(REPLAY_ENGINE_ARCHIVES)) {
  const temp = mkdtempSync(join(tmpdir(), 'banksim-replay-'));
  try {
    assert(/^[0-9a-f]{40}$/.test(archive.commit) && /^[a-z0-9-]+\.js$/.test(archive.file));
    const tar = execFileSync('git', ['archive', archive.commit, 'src'], { maxBuffer: 64 * 1024 * 1024 });
    execFileSync('tar', ['-xf', '-', '-C', temp], { input: tar });
    const outfile = join(output, archive.file);
    const result = await build({
      absWorkingDir: temp, entryPoints: ['src/application/replaySavePrototype.ts'],
      bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
      nodePaths: [resolve(root, 'node_modules')], outfile, metafile: true, minify: true,
    });
    if (version === REPLAY_ENGINE_VERSION) {
      // The live writer and archived reader must share the exact simulation and
      // replay implementation. Any dependency change requires a new version pin.
      for (const input of Object.keys(result.metafile!.inputs)) {
        const archivedPath = resolve(temp, input);
        const source = relative(temp, archivedPath);
        if (!source.startsWith('src/')) continue;
        assert(readFileSync(archivedPath).equals(readFileSync(resolve(root, source))),
          'Replay engine changed: ' + source + '. Register a new immutable engine version before release.');
      }
      const archived = await import(pathToFileURL(outfile).href);
      assert.equal(archived.REPLAY_ENGINE_VERSION, version);
      // Exercise the actual shipped archive, rather than the development import.
      const prepared = prepareScenarioSession(null, { seed: 123456789, startDate: '2025-12-31T00:00:00.000Z' });
      const controller = new SimulationController(prepared.config);
      const initial = createPlayerSessionState({ prepared, controller, scenarioId: null, runId: 'archive-smoke' });
      const next = closePlayerSessionMonth(initial, controller);
      assert(next.accepted);
      const save = await createReplaySave(next.session, [await canonicalBankStateHash(initial.bankState), await canonicalBankStateHash(next.session.bankState)]);
      const restored = await archived.restoreReplaySave(save);
      assert.equal(await canonicalBankStateHash(restored.bankState), save.hashes[1]);
      console.log('Verified shipped replay engine ' + version);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
