#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProviderKey, StudioAdminApi } from './adminApi.js';
import { parseStudioDefinition } from './definition.js';
import { listStoredEvals, listStoredRuns, loadStoredEval, markStoredCandidateDeleted, migrateStoredMetrics, saveNewEval, studioRoot } from './persistence.js';
import { StudioOrchestrator } from './orchestrator.js';
import { aggregateTrials } from './economics.js';
import { readEconomicMetrics } from './economic-store.js';
import { studioHtml } from './ui.js';

const json = (res: ServerResponse, status: number, value: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
};

const body = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > 1_000_000) throw new Error('Request body exceeds 1 MB');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
};

const safePart = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'candidate';

export const startStudio = async (args: { port?: number; dataDirectory?: string; adminTokenEnv?: string; localServerUrl?: string } = {}): Promise<void> => {
  const root = studioRoot(args.dataDirectory);
  const adminTokenEnv = args.adminTokenEnv || process.env.BANKSIM_EVAL_ADMIN_TOKEN_ENV || 'BANKSIM_ADMIN_TOKEN';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(adminTokenEnv)) throw new Error('Admin token setting must be an environment-variable name');
  const token = randomBytes(32).toString('base64url');
  const host = '127.0.0.1';
  const port = args.port ?? Number(process.env.BANKSIM_EVAL_STUDIO_PORT || 4179);
  const basePath = process.env.BANKSIM_EVAL_STUDIO_BASE_PATH || '';
  if (basePath && !/^\/[a-z0-9-]+$/.test(basePath)) throw new Error('Studio base path must be one lowercase URL path segment');
  const configuredOrigin = process.env.BANKSIM_EVAL_STUDIO_ORIGIN;
  if (configuredOrigin) {
    let parsedOrigin: URL;
    try { parsedOrigin = new URL(configuredOrigin); } catch { throw new Error('Studio origin must be an absolute HTTP(S) origin'); }
    if (!['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.origin !== configuredOrigin) throw new Error('Studio origin must be an absolute HTTP(S) origin without a path');
  }
  const allowedOrigins = new Set([`http://${host}:${port}`, `http://localhost:${port}`, ...(configuredOrigin ? [configuredOrigin] : [])]);
  migrateStoredMetrics(root);
  const orchestrator = new StudioOrchestrator(root, adminTokenEnv);

  const app = createServer(async (req, res) => {
    const hostname = ((req.headers.host || '').split(':')[0] ?? '').replace(/^\[|\]$/g, '');
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return json(res, 403, { error: 'Studio accepts loopback hostnames only' });
    let url: URL;
    try { url = new URL(req.url || '/', `http://${host}:${port}`); }
    catch { return json(res, 400, { error: 'Invalid request URL' }); }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      return res.end(studioHtml(token, basePath, args.localServerUrl ?? process.env.BANKSIM_LOCAL_API_URL));
    }
    if (req.headers['x-banksim-studio-token'] !== token) return json(res, 401, { error: 'Local Studio session expired; reload the page' });
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '')) {
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) return json(res, 403, { error: 'Cross-origin request rejected' });
    }
    try {
      if (req.method === 'GET' && url.pathname === '/api/evals') return json(res, 200, listStoredEvals(root));
      if (req.method === 'GET' && url.pathname === '/api/history') return json(res, 200, listStoredRuns(root));
      if (req.method === 'POST' && url.pathname === '/api/scenarios') {
        const input = await body(req) as { serverUrl?: unknown };
        if (typeof input.serverUrl !== 'string') return json(res, 400, { error: 'serverUrl is required' });
        const adminToken = process.env[adminTokenEnv];
        if (!adminToken) return json(res, 400, { error: `Admin token environment variable ${adminTokenEnv} is not set` });
        const admin = new StudioAdminApi(input.serverUrl, adminToken);
        const [runtime, scenarios] = await Promise.all([admin.runtime(), admin.scenarios()]);
        return json(res, 200, { runtime, scenarios });
      }
      if (req.method === 'POST' && url.pathname === '/api/models') {
        const input = await body(req) as { baseUrl?: unknown; apiKeyEnv?: unknown };
        if (typeof input.baseUrl !== 'string' || typeof input.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(input.apiKeyEnv)) return json(res, 400, { error: 'Provider URL and API-key environment-variable name are required' });
        const base = new URL(input.baseUrl);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname.toLowerCase());
        if (!['https:', 'http:'].includes(base.protocol) || (base.protocol !== 'https:' && !loopback) || base.username || base.password || base.search || base.hash) return json(res, 400, { error: 'Provider URL must use HTTPS except for loopback and contain no credentials or query parameters' });
        checkProviderKey(input.apiKeyEnv, adminTokenEnv);
        const apiKey = process.env[input.apiKeyEnv];
        if (!apiKey) return json(res, 400, { error: `API-key environment variable ${input.apiKeyEnv} is not set on the Studio server` });
        const path = base.pathname.replace(/\/+$/, '').replace(/\/(?:responses|chat\/completions)$/, '');
        base.pathname = path.endsWith('/models') ? path : `${path}/models`;
        base.search = '';
        let response: Response;
        try {
          response = await fetch(base, { headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
        } catch {
          return json(res, 502, { error: 'Could not reach the provider model catalogue' });
        }
        if (!response.ok) return json(res, 502, { error: `Provider model catalogue returned HTTP ${response.status}` });
        let payload: unknown;
        try { payload = await response.json(); } catch { return json(res, 502, { error: 'Provider model catalogue returned invalid JSON' }); }
        const items = payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data) ? (payload as { data: unknown[] }).data : [];
        const models = [...new Set(items.flatMap((item) => item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id.trim() ? [(item as { id: string }).id] : []))].sort();
        return json(res, 200, { models });
      }
      if (req.method === 'POST' && url.pathname === '/api/evals') {
        const definition = parseStudioDefinition(await body(req));
        for (const candidate of definition.candidates) {
          if (candidate.apiKeyEnv) checkProviderKey(candidate.apiKeyEnv, adminTokenEnv);
        }
        const stored = saveNewEval(root, definition);
        return json(res, 201, { id: stored.definition.id });
      }
      const runMatch = url.pathname.match(/^\/api\/evals\/([A-Za-z0-9_-]{1,80})\/(run|resume|stop)$/);
      if (req.method === 'POST' && runMatch) {
        const id = runMatch[1]!;
        const action = runMatch[2]!;
        if (action === 'stop') return orchestrator.stop(id) ? json(res, 202, { stopping: true }) : json(res, 409, { error: 'No candidate is currently at a safe stop point' });
        if (orchestrator.isRunning(id)) return json(res, 409, { error: 'This Eval is already running' });
        const unfinished = loadStoredEval(root, id).manifest.candidates.filter((item) => item.status !== 'completed' && item.status !== 'deleted');
        if (!unfinished.length) return json(res, 409, { error: 'No unfinished candidates remain' });
        if (action === 'run' && unfinished.some((item) => item.runId)) return json(res, 409, { error: 'Choose Resume to continue an existing Eval' });
        void orchestrator.run(id, action === 'resume').catch((error: unknown) => {
          process.stderr.write(`Eval Studio run failed for ${id}: ${error instanceof Error ? error.message : 'unknown error'}\n`);
        });
        return json(res, 202, { accepted: true });
      }
      const candidateDeleteMatch = url.pathname.match(/^\/api\/evals\/([A-Za-z0-9_-]{1,80})\/candidates\/([A-Za-z0-9_-]{1,80})$/);
      if (req.method === 'DELETE' && candidateDeleteMatch) {
        const [, id, candidateId] = candidateDeleteMatch;
        if (orchestrator.isRunning(id!)) return json(res, 409, { error: 'Stop the Eval and wait for it to finish before deleting a run' });
        const stored = loadStoredEval(root, id!);
        const state = stored.manifest.candidates.find((item) => item.candidateId === candidateId);
        if (!state?.runId || state.status === 'deleted') return json(res, 404, { error: 'BankSim database run not found for this candidate' });
        const runId = state.runId;
        await orchestrator.deleteCandidateRun(id!, candidateId!);
        return json(res, 200, { deleted: true, runId });
      }
      const candidateArchiveMatch = url.pathname.match(/^\/api\/evals\/([A-Za-z0-9_-]{1,80})\/candidates\/([A-Za-z0-9_-]{1,80})\/archive$/);
      if (req.method === 'DELETE' && candidateArchiveMatch) {
        const [, id, candidateId] = candidateArchiveMatch;
        if (orchestrator.isRunning(id!)) return json(res, 409, { error: 'Stop the Eval and wait for it to finish before removing history' });
        markStoredCandidateDeleted(root, id!, candidateId!);
        return json(res, 200, { removedFromStudio: true });
      }
      const artifactMatch = url.pathname.match(/^\/api\/evals\/([A-Za-z0-9_-]{1,80})\/artifact\/([A-Za-z0-9_-]{1,80})$/);
      if (req.method === 'GET' && artifactMatch) {
        const id = artifactMatch[1]!;
        const candidateId = artifactMatch[2]!;
        const stored = loadStoredEval(root, id);
        const state = stored.manifest.candidates.find((item) => item.candidateId === candidateId);
        if (!state?.outputDirectory) return json(res, 404, { error: 'Candidate artifact not found' });
        const artifact = url.searchParams.get('name');
        const file = artifact === 'transcript' ? 'transcript.jsonl' : artifact === 'export' ? 'player-export.json' : artifact === 'scenario' ? 'scenario-evaluation.json' : null;
        if (!file) return json(res, 400, { error: 'Unknown artifact type' });
        const path = join(state.outputDirectory, 'client-run', safePart(state.runId || ''), file);
        if (!existsSync(path)) return json(res, 404, { error: 'Artifact is not available yet' });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${file}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(readFileSync(path));
      }
      const evalMatch = url.pathname.match(/^\/api\/evals\/([A-Za-z0-9_-]{1,80})$/);
      if (req.method === 'GET' && evalMatch) {
        const id = evalMatch[1]!;
        const stored = loadStoredEval(root, id);
        const metrics = readEconomicMetrics(root, id);
        // Include chart data in this HTTP response without duplicating it in manifest.json.
        const manifest = { ...stored.manifest, candidates: stored.manifest.candidates.map(candidate => {
          const points = metrics.get(candidate.candidateId);
          if (!candidate.result && !points?.length) return candidate;
          // Keep the existing response contract for charts and API consumers.
          return { ...candidate, result: { ...candidate.result, economicMetrics: points ?? [] } };
        }) };
        return json(res, 200, { definition: stored.definition, manifest, aggregate: aggregateTrials(stored.definition, stored.manifest.candidates, metrics), running: orchestrator.isRunning(id) });
      }
      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      return json(res, 400, { error: error instanceof Error ? error.message : 'Studio request failed' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    app.once('error', reject);
    app.listen(port, host, () => { app.off('error', reject); resolve(); });
  });
  process.stdout.write(`BankSim Eval Studio listening at http://${host}:${port}\nData directory: ${root}\nAdmin token variable: ${adminTokenEnv}\nPress Ctrl-C to stop.\n`);
  const close = () => {
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    orchestrator.stopAll();
    app.close();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
};
