import type { StudioRuntimeInfo, StudioScenario } from './types.js';

export const checkProviderKey = (name: string, adminTokenEnv: string, baseUrl?: string | URL): void => {
  const reserved = [adminTokenEnv, 'BANKSIM_ADMIN_TOKEN', 'BANKSIM_LOCAL_ADMIN_TOKEN'];
  const key = process.env[name];
  if (reserved.some((variable) => variable.toUpperCase() === name.toUpperCase() || (key && process.env[variable] === key))) {
    throw new Error('The BankSim admin token cannot be used as a model API key');
  }
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (name.toUpperCase() === 'ANTHROPIC_API_KEY' || (anthropicKey && key === anthropicKey)) {
    if (!baseUrl || new URL(baseUrl).origin !== 'https://api.anthropic.com') {
      throw new Error('The Anthropic API key can only be used with https://api.anthropic.com');
    }
  }
};

export class StudioAdminApi {
  private readonly baseUrl: string;

  constructor(serverUrl: string, private readonly token: string) {
    const url = new URL(serverUrl);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
    if (!['https:', 'http:'].includes(url.protocol) || (url.protocol !== 'https:' && !loopback) || url.username || url.password || url.search || url.hash) {
      throw new Error('BankSim API URL must use HTTPS except for loopback and must not contain credentials, query parameters or fragments');
    }
    const localUrl = process.env.BANKSIM_LOCAL_API_URL;
    if (localUrl && new URL(localUrl).href !== url.href) throw new Error('Local Studio requires its own BankSim server URL');
    this.baseUrl = `${url.toString().replace(/\/$/, '')}/admin/v1`;
    if (!token || token.length < 32) throw new Error('The BankSim admin token must be at least 32 characters');
  }

  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    let response: Response;
    try {
      const send = () => fetch(`${this.baseUrl}${path}`, {
        method, redirect: 'error',
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      response = await send();
      if (response.status === 429) {
        const delay = Number(response.headers.get('retry-after') ?? 1);
        if (Number.isFinite(delay) && delay >= 0 && delay <= 60) {
          await response.body?.cancel();
          await new Promise((resolve) => setTimeout(resolve, delay * 1000));
          response = await send();
        }
      }
    } catch {
      throw new Error(`Could not reach the BankSim admin API at ${this.baseUrl}`);
    }
    let data: Record<string, unknown>;
    try { data = await response.json() as Record<string, unknown>; } catch { throw new Error(`BankSim admin API returned invalid JSON (HTTP ${response.status})`); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('BankSim admin API returned an invalid response');
    if (!response.ok) {
      const error = data.error as Record<string, unknown> | undefined;
      throw new Error(typeof error?.message === 'string' ? error.message : `BankSim admin API request failed (HTTP ${response.status})`);
    }
    return data as T;
  }

  runtime(): Promise<StudioRuntimeInfo> { return this.request<StudioRuntimeInfo>('/runtime'); }

  async scenarios(): Promise<StudioScenario[]> {
    const result = await this.request<{ scenarios: StudioScenario[] }>('/scenarios');
    return result.scenarios;
  }

  createRun(input: { engineVersion: string; scenarioId: string | null; seed: number; startDate: string; horizonMonths: number; limits: { maxModelTurns: number; maxToolCalls: number } }): Promise<{ runId: string; manifest: Record<string, unknown> }> {
    return this.request<{ runId: string; manifest: Record<string, unknown> }>('/runs', 'POST', input);
  }

  issuePlayerToken(runId: string): Promise<{ credentialId: string; token: string }> {
    return this.request<{ credentialId: string; token: string }>(`/runs/${encodeURIComponent(runId)}/credentials`, 'POST', { scopes: ['player:read', 'player:write', 'player:export'] });
  }

  runInfo(runId: string): Promise<{ status: string; revision: number; manifest: Record<string, unknown>; credentials?: Array<{ credentialId: string; scopes: string[]; revokedAt?: string | null }> }> {
    return this.request(`/runs/${encodeURIComponent(runId)}`);
  }

  revokeCredential(runId: string, credentialId: string): Promise<unknown> {
    return this.request(`/runs/${encodeURIComponent(runId)}/credentials/${encodeURIComponent(credentialId)}`, 'DELETE');
  }

  stopRun(runId: string, reason: string): Promise<{ status: string }> {
    return this.request(`/runs/${encodeURIComponent(runId)}/stop`, 'POST', { reason });
  }

  deleteRun(runId: string): Promise<{ deleted: boolean }> {
    return this.request(`/runs/${encodeURIComponent(runId)}`, 'DELETE');
  }
}
