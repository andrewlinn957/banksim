import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'node:crypto';
import { MAX_COMPRESSED_SAVE_BYTES, SAVE_CODE_ALPHABET, SAVE_CODE_LENGTH, SAVE_RETENTION_DAYS, normalizeSaveCode, formatSaveCode } from '../src/application/publicSaveFormat';

const DAY = 86400000;
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const randomCode = () => Array.from(randomBytes(SAVE_CODE_LENGTH), byte => SAVE_CODE_ALPHABET[byte & 31]).join('');

export async function createPublicSaveServer(options: {
  databasePath: string; allowedOrigin: string; now?: () => number; retentionDays?: number; maxBytes?: number; maxRecords?: number; rateLimitMax?: number;
}) {
  const db = new Database(options.databasePath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS public_saves (code TEXT PRIMARY KEY, payload BLOB NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS public_saves_expiry ON public_saves(expires_at);');
  const now = options.now ?? Date.now;
  const retention = (options.retentionDays ?? SAVE_RETENTION_DAYS) * DAY;
  const maxBytes = options.maxBytes ?? 1024 * 1024 * 1024;
  const maxRecords = options.maxRecords ?? 5000;
  const removeExpired = db.prepare('DELETE FROM public_saves WHERE expires_at <= ?');
  const usage = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(length(payload)), 0) AS bytes FROM public_saves');
  const insert = db.prepare('INSERT OR IGNORE INTO public_saves(code, payload, digest, expires_at) VALUES (?, ?, ?, ?)');
  const select = db.prepare('SELECT payload, digest FROM public_saves WHERE code = ? AND expires_at > ?');
  const store = db.transaction((payload: Buffer, time: number) => {
    removeExpired.run(time);
    const totals = usage.get() as { count: number; bytes: number };
    if (totals.count >= maxRecords || totals.bytes + payload.length > maxBytes) return null;
    const digest = checksum(payload);
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomCode();
      if (insert.run(code, payload, digest, time + retention).changes === 1) return code;
    }
    throw new Error('Unable to allocate save code');
  });

  // Public storage is separate from the evaluation service. Never decode, execute or
  // trust a player's payload on the server; treat it as a bounded opaque gzip blob.
  const app = Fastify({ logger: false, bodyLimit: MAX_COMPRESSED_SAVE_BYTES });
  await app.register(rateLimit, { max: options.rateLimitMax ?? 120, timeWindow: '1 minute' });
  app.addHook('onClose', async () => { db.close(); });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origin = request.headers.origin;
    if (origin && origin !== options.allowedOrigin) return reply.code(403).send({ error: 'Origin not allowed' });
    if (origin === options.allowedOrigin) {
      reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin')
        .header('Access-Control-Allow-Methods', 'POST, OPTIONS').header('Access-Control-Allow-Headers', 'Content-Type');
    }
  });
  app.options('/v1/saves', async (_req, reply) => reply.code(204).send());
  app.options('/v1/saves/load', async (_req, reply) => reply.code(204).send());
  app.get('/health', async () => ({ status: 'ok' }));
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.post('/v1/saves', async (request, reply) => {
    const payload = request.body;
    if (!Buffer.isBuffer(payload) || payload.length < 18 || payload[0] !== 0x1f || payload[1] !== 0x8b || payload[2] !== 8) {
      return reply.code(400).send({ error: 'Expected compressed BankSim save' });
    }
    const time = now();
    const code = store(payload, time);
    if (!code) return reply.code(507).send({ error: 'Save storage is full' });
    return reply.code(201).send({ code: formatSaveCode(code), expiresAt: new Date(time + retention).toISOString() });
  });
  app.post('/v1/saves/load', { bodyLimit: 1024 }, async (request, reply) => {
    const body = request.body as { code?: unknown } | null;
    const code = typeof body?.code === 'string' && body.code.length <= 64 ? normalizeSaveCode(body.code) : null;
    if (!code) return reply.code(400).send({ error: 'Invalid save code' });
    const row = select.get(code, now()) as { payload: Buffer; digest: string } | undefined;
    if (!row) return reply.code(404).send({ error: 'Save not found or expired' });
    if (checksum(row.payload) !== row.digest) return reply.code(500).send({ error: 'Stored save is corrupt' });
    return reply.type('application/octet-stream').send(row.payload);
  });
  return app;
}
