export interface HttpResult<T = unknown> {
  status: number;
  data: T;
}

export class ApiTransportError extends Error {
  constructor(message: string, readonly causeValue?: unknown) {
    super(message);
    this.name = 'ApiTransportError';
  }
}

export class BankSimApiClient {
  constructor(
    readonly baseUrl: string,
    private readonly runId: string,
    private readonly playerToken: string,
    private readonly timeoutMs = 300_000,
  ) {}

  async request<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<HttpResult<T>> {
    const url = `${this.baseUrl}/api/v1/runs/${encodeURIComponent(this.runId)}${path}`;
    const send = () => fetch(url, {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${this.playerToken}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let response: Response;
    try {
      response = await send();
      if (response.status === 429) {
        // Fastify supplies Retry-After in seconds. Keep the exact command ID on retry.
        const seconds = Number(response.headers.get('retry-after') ?? 1);
        if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 60) {
          await response.body?.cancel();
          await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
          response = await send();
        }
      }
    } catch (error) {
      throw new ApiTransportError('BankSim request did not produce a response', error);
    }
    if ([401, 403, 408, 429].includes(response.status)) {
      await response.body?.cancel();
      throw new ApiTransportError(`BankSim request failed with HTTP ${response.status}`);
    }
    let data: unknown;
    try {
      data = await response.json() as unknown;
    } catch (error) {
      throw new ApiTransportError(`BankSim returned incomplete or invalid JSON (HTTP ${response.status})`, error);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new ApiTransportError(`BankSim returned an invalid response envelope (HTTP ${response.status})`);
    }
    if (response.status === 409 && (data as { error?: { code?: string } }).error?.code === 'INCOMPATIBLE_ENGINE') {
      throw new ApiTransportError('This run requires the original BankSim engine build, dependency lock and Node runtime. Resume on a matching server.');
    }
    if (response.status >= 500 && (data as { status?: unknown }).status !== 'server_error') {
      throw new ApiTransportError(`BankSim request failed with HTTP ${response.status}`);
    }
    return { status: response.status, data: data as T };
  }

  get<T = unknown>(path: string): Promise<HttpResult<T>> {
    return this.request<T>('GET', path);
  }

  post<T = unknown>(path: string, body: unknown): Promise<HttpResult<T>> {
    return this.request<T>('POST', path, body);
  }

  getCommand<T = unknown>(commandId: string): Promise<HttpResult<T>> {
    return this.get<T>(`/commands/${encodeURIComponent(commandId)}`);
  }

  async report<T = unknown>(reportId: string, query: Record<string, unknown> = {}): Promise<HttpResult<T>> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) value.forEach((item) => search.append(key, String(item)));
      else search.set(key, String(value));
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return this.get<T>(`/reports/${encodeURIComponent(reportId)}${suffix}`);
  }
}
