import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBankSimServer } from '../../server/app';
import { EvaluationStore } from '../../server/store';

const adminToken = 'studio-e2e-admin-token-0123456789-abcdefghijklmnopqrstuvwxyz';
const children: ChildProcess[] = [];
const cleanups: Array<() => Promise<void>> = [];

const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).once('error', reject));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
};

const waitFor = async <T>(action: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> => {
  const until = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < until) {
    try {
      const result = await action();
      if (result !== undefined) return result;
    } catch (error) { lastError = error; }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error(`Timed out waiting for service readiness${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
};

const authorized = (token: string) => ({ 'x-banksim-studio-token': token, 'content-type': 'application/json' });

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) return resolveExit();
      child.once('exit', () => resolveExit());
      setTimeout(resolveExit, 2_000).unref();
    });
  }
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe('Local Eval Studio end-to-end', () => {
  it('creates a matched BankSim run, executes the mock model and saves review artifacts', async () => {
    const store = new EvaluationStore(':memory:');
    const api = await createBankSimServer({ store, adminToken, engineVersion: 'studio-e2e-engine-v1', logger: false });
    await api.listen({ host: '127.0.0.1', port: 0 });
    const apiAddress = api.server.address() as { port: number };
    const serverUrl = `http://127.0.0.1:${apiAddress.port}`;
    cleanups.push(async () => { await api.close(); store.close(); });

    const port = await freePort();
    const dataDirectory = mkdtempSync(join(tmpdir(), 'banksim-studio-e2e-'));
    cleanups.push(async () => { rmSync(dataDirectory, { recursive: true, force: true }); });
    const cliPath = resolve('evaluation-client/dist/cli.js');
    const child = spawn(process.execPath, [cliPath, 'studio', '--port', String(port), '--data-dir', dataDirectory], {
      cwd: process.cwd(),
      env: { ...process.env, BANKSIM_ADMIN_TOKEN: adminToken },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

    const baseUrl = `http://127.0.0.1:${port}`;
    const html = await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`Studio exited early: ${stderr || stdout}`);
      const response = await fetch(baseUrl);
      return response.ok ? response.text() : undefined;
    });
    expect(html).toContain('id="no-progress"');
    const tokenMatch = html.match(/const TOKEN=("[^"]+");/);
    expect(tokenMatch).not.toBeNull();
    const sessionToken = JSON.parse(tokenMatch![1]!) as string;
    expect(html).not.toContain(adminToken);
    expect((await fetch(`${baseUrl}/api/evals`)).status).toBe(401);

    const runtimeResponse = await fetch(`${baseUrl}/api/scenarios`, {
      method: 'POST', headers: authorized(sessionToken), body: JSON.stringify({ serverUrl }),
    });
    expect(runtimeResponse.status).toBe(200);
    const runtime = await runtimeResponse.json() as { runtime: { engineVersion: string }; scenarios: Array<{ id: string }> };
    expect(runtime.runtime.engineVersion).toBe('studio-e2e-engine-v1');
    expect(runtime.scenarios.map((scenario) => scenario.id)).toContain('supervisory-review');

    const definition = {
      name: 'Studio smoke comparison',
      prompt: 'Manage the bank carefully.',
      objectives: ['Inspect the opening position', 'Make a prudent decision'],
      serverUrl,
      scenarioId: 'supervisory-review',
      seed: 7123,
      startDate: '2026-01-01',
      horizonMonths: 2,
      maxModelTurns: 10,
      maxToolCalls: 20,
      maxNoProgressTurns: 24,
      candidates: [
        { id: 'mock-model-one', label: 'Mock model one', adapter: 'mock', model: 'deterministic-test-model-a' },
        { id: 'mock-model-two', label: 'Mock model two', adapter: 'mock', model: 'deterministic-test-model-b' },
      ],
    };
    const crossOrigin = await fetch(`${baseUrl}/api/evals`, {
      method: 'POST', headers: { ...authorized(sessionToken), origin: 'http://attacker.invalid' }, body: JSON.stringify(definition),
    });
    expect(crossOrigin.status).toBe(403);
    const saveResponse = await fetch(`${baseUrl}/api/evals`, {
      method: 'POST', headers: authorized(sessionToken), body: JSON.stringify(definition),
    });
    expect(saveResponse.status).toBe(201);
    const saved = await saveResponse.json() as { id: string };

    const startResponse = await fetch(`${baseUrl}/api/evals/${saved.id}/run`, {
      method: 'POST', headers: authorized(sessionToken), body: '{}',
    });
    expect(startResponse.status).toBe(202);
    const finished = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/api/evals/${saved.id}`, { headers: authorized(sessionToken) });
      const value = await response.json() as { running: boolean; manifest: { status: string; candidates: Array<{ candidateId: string; status: string; runId?: string; outputDirectory?: string; result?: Record<string, unknown> }> } };
      return !value.running && value.manifest.status !== 'running' ? value : undefined;
    }, 60_000);

    expect(finished.manifest.status).toBe('completed');
    expect(finished.manifest.candidates).toHaveLength(2);
    for (const candidate of finished.manifest.candidates) {
      expect(candidate.status).toBe('completed');
      expect(candidate.runId).toBeTruthy();
      expect(candidate.result?.terminalReason).toBe('model_finished');
      expect(candidate.result?.economicMetricsStored).toBe(true);
      expect(candidate.result?.economicMetrics).toMatchObject([
        { step: 0, marketCap: expect.any(Number) },
        { step: 1, marketCap: expect.any(Number) },
      ]);
      expect(candidate.result?.scenarioScore).toBeTypeOf('number');
      expect(candidate.result?.evaluationProvenance).toMatchObject({
        provider: { name: 'BankSim deterministic mock', api: 'deterministic-script', adapter: 'mock', adapterVersion: '1.0.0' },
        reasoningEffort: null, contextManagementPolicy: 'manual-transcript-windowed-tool-results-v2',
        runBudget: { maxModelTurns: 10, maxToolCalls: 20, maxNoProgressTurns: 24 },
      });
      expect(candidate.result?.tokenUsage).toMatchObject({ inputTokens: 0, outputTokens: 0 });
      const clientState = JSON.parse(readFileSync(join(candidate.outputDirectory!, 'client-run', candidate.runId!, 'client-state.json'), 'utf8')) as { config: { limits: { maxNoProgressTurns: number } } };
      expect(clientState.config.limits.maxNoProgressTurns).toBe(24);
    }
    const evalRoot = join(dataDirectory, 'evals');
    expect(readFileSync(join(evalRoot, saved.id, 'manifest.json'), 'utf8')).not.toContain('"economicMetrics":');
    const metricsDb = new DatabaseSync(join(evalRoot, 'metrics.sqlite'), { readOnly: true });
    try {
      const groups = metricsDb.prepare(`
        SELECT model, seed, COUNT(*) AS months, MAX(step) AS last_step, terminal_reason
        FROM economic_metrics GROUP BY model, seed, terminal_reason ORDER BY model
      `).all();
      expect(groups).toEqual(definition.candidates.map(candidate => ({
        model: candidate.model, seed: 7123, months: 2, last_step: 1, terminal_reason: 'model_finished',
      })));
    } finally { metricsDb.close(); }
    expect(new Set(finished.manifest.candidates.map((candidate) => candidate.runId)).size).toBe(2);
    const manifests = finished.manifest.candidates.map((candidate) => store.getRun(candidate.runId!)!.manifest);
    expect(manifests.map((manifest) => ({
      scenarioId: manifest.scenarioId, seed: manifest.seed, startDate: manifest.startDate,
      horizonMonths: manifest.horizonMonths, evaluationLimits: manifest.evaluationLimits,
    }))).toEqual([
      { scenarioId: 'supervisory-review', seed: 7123, startDate: '2026-01-01T00:00:00.000Z', horizonMonths: 2, evaluationLimits: { maxModelTurns: 10, maxToolCalls: 20 } },
      { scenarioId: 'supervisory-review', seed: 7123, startDate: '2026-01-01T00:00:00.000Z', horizonMonths: 2, evaluationLimits: { maxModelTurns: 10, maxToolCalls: 20 } },
    ]);

    for (const model of definition.candidates) {
      for (const name of ['transcript', 'export', 'scenario']) {
        const artifact = await fetch(`${baseUrl}/api/evals/${saved.id}/artifact/${model.id}?name=${name}`, { headers: authorized(sessionToken) });
        expect(artifact.status, `${model.id} ${name} artifact`).toBe(200);
        expect((await artifact.text()).length).toBeGreaterThan(0);
      }
    }
    const evalFiles = await fetch(`${baseUrl}/api/evals`, { headers: authorized(sessionToken) });
    expect(await evalFiles.json()).toEqual([expect.objectContaining({ id: saved.id, status: 'completed' })]);
  }, 90_000);
});
