export class ModelCatalogueError extends Error {}

export async function discoverProviderModels(url: URL, apiKey: string, fetcher = fetch): Promise<string[]> {
  const base = new URL(url);
  const anthropic = base.origin === 'https://api.anthropic.com' && base.pathname === '/v1/models';
  const headers: Record<string, string> = anthropic
    ? { accept: 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { accept: 'application/json', authorization: `Bearer ${apiKey}` };
  const models = new Set<string>();
  const seen = new Set<string>();
  const signal = AbortSignal.timeout(20_000);
  for (let page = 0; page < 25; page++) {
    const response = await fetcher(base, { headers, redirect: 'error', signal });
    if (!response.ok) throw new ModelCatalogueError(`Provider model catalogue returned HTTP ${response.status}`);
    let payload: { data?: unknown; has_more?: unknown; last_id?: unknown } | null;
    try { payload = await response.json(); }
    catch { throw new ModelCatalogueError('Provider model catalogue returned invalid JSON'); }
    for (const item of Array.isArray(payload?.data) ? payload.data : []) {
      if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) models.add(item.id);
    }
    if (!anthropic || payload?.has_more !== true) return [...models].sort();
    const cursor = payload.last_id;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) {
      throw new ModelCatalogueError('Anthropic returned an invalid model catalogue cursor');
    }
    seen.add(cursor);
    base.searchParams.set('after_id', cursor);
  }
  throw new ModelCatalogueError('Anthropic model catalogue exceeded the page limit');
}
