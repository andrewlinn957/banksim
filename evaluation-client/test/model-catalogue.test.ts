import { expect, test } from 'vitest';
import { discoverProviderModels } from '../src/studio/model-catalogue';

test('uses Anthropic native headers and follows model pages', async () => {
  const urls: string[] = [];
  const mock: typeof fetch = async (input, init) => {
    urls.push(String(input));
    expect(new Headers(init?.headers).get('x-api-key')).toBe('synthetic');
    expect(new Headers(init?.headers).get('authorization')).toBeNull();
    expect(new Headers(init?.headers).get('anthropic-version')).toBe('2023-06-01');
    expect(init?.redirect).toBe('error');
    return Response.json(urls.length === 1
      ? { data: [{ id: 'claude-sonnet' }], has_more: true, last_id: 'cursor/1' }
      : { data: [{ id: 'claude-opus' }, { id: 'claude-sonnet' }], has_more: false });
  };
  expect(await discoverProviderModels(new URL('https://api.anthropic.com/v1/models'), 'synthetic', mock))
    .toEqual(['claude-opus', 'claude-sonnet']);
  expect(urls).toEqual(['https://api.anthropic.com/v1/models', 'https://api.anthropic.com/v1/models?after_id=cursor%2F1']);
});

test('keeps bearer authentication for other providers', async () => {
  const mock: typeof fetch = async (_input, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic');
    expect(new Headers(init?.headers).get('x-api-key')).toBeNull();
    return Response.json({ data: [{ id: 'gemini' }], has_more: true });
  };
  expect(await discoverProviderModels(new URL('https://generativelanguage.googleapis.com/v1beta/openai/models'), 'synthetic', mock)).toEqual(['gemini']);
});

test('rejects repeated pagination cursors', async () => {
  const mock: typeof fetch = async () => Response.json({ data: [], has_more: true, last_id: 'repeat' });
  await expect(discoverProviderModels(new URL('https://api.anthropic.com/v1/models'), 'synthetic', mock)).rejects.toThrow('invalid model catalogue cursor');
});
