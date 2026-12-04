import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { createPublicSaveServer } from './publicSaves';

const origin = 'https://andrewlinn957.github.io';
const payload = gzipSync('a compressed snapshot');
describe('separate public save service', () => {
  it('creates independent immutable codes, restores exact bytes, checks expiry and restricts CORS', async () => {
    let now = 1000;
    const app = await createPublicSaveServer({ databasePath: ':memory:', allowedOrigin: origin, now: () => now, retentionDays: 1 });
    try {
      const preflight = await app.inject({ method: 'OPTIONS', url: '/v1/saves', headers: { origin, 'access-control-request-method': 'POST' } });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(origin);
      const save = (body: Buffer) => app.inject({ method: 'POST', url: '/v1/saves', headers: { origin, 'content-type': 'application/octet-stream' }, payload: body });
      const load = (code: string) => app.inject({ method: 'POST', url: '/v1/saves/load', headers: { origin }, payload: { code } });
      const first = await save(payload);
      expect(first.statusCode).toBe(201);
      const second = await save(gzipSync('different game'));
      expect(second.statusCode).toBe(201);
      const code = first.json().code;
      expect(code).toMatch(/^BS-(?:[0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(second.json().code).not.toBe(code);
      const restored = await load(code.toLowerCase().replaceAll('-', ''));
      expect(restored.statusCode).toBe(200);
      expect(restored.rawPayload).toEqual(payload);
      expect((await load('invalid')).statusCode).toBe(400);
      expect((await save(Buffer.from('bad'))).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/v1/saves/load', headers: { origin: 'https://other.example' }, payload: { code } })).statusCode).toBe(403);
      now += 86400000;
      expect((await load(code)).statusCode).toBe(404);
    } finally { await app.close(); }
  });
  it('refuses new saves when full without evicting an existing snapshot', async () => {
    const app = await createPublicSaveServer({ databasePath: ':memory:', allowedOrigin: origin, maxRecords: 1 });
    try {
      const save = () => app.inject({ method: 'POST', url: '/v1/saves', headers: { 'content-type': 'application/octet-stream' }, payload });
      const first = await save();
      expect(first.statusCode).toBe(201);
      expect((await save()).statusCode).toBe(507);
      expect((await app.inject({ method: 'POST', url: '/v1/saves/load', payload: { code: first.json().code } })).rawPayload).toEqual(payload);
    } finally { await app.close(); }
  });
});
