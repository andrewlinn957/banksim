import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createPublicSaveServer } from './publicSaves';

const databasePath = process.env.BANKSIM_PUBLIC_SAVE_DATABASE?.trim() || './data/public-saves.sqlite3';
const allowedOrigin = process.env.BANKSIM_PUBLIC_SAVE_ORIGIN?.trim();
if (!allowedOrigin || new URL(allowedOrigin).origin !== allowedOrigin) throw new Error('Set BANKSIM_PUBLIC_SAVE_ORIGIN to the exact frontend origin.');
mkdirSync(dirname(resolve(databasePath)), { recursive: true, mode: 0o700 });
const app = await createPublicSaveServer({ databasePath, allowedOrigin });
await app.listen({ host: process.env.BANKSIM_PUBLIC_SAVE_HOST || '127.0.0.1', port: Number(process.env.BANKSIM_PUBLIC_SAVE_PORT || 3001) });
let closing = false;
const close = async () => { if (closing) return; closing = true; await app.close(); process.exit(0); };
process.once('SIGINT', () => { void close(); });
process.once('SIGTERM', () => { void close(); });
