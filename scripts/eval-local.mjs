import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { startStudio } from '../evaluation-client/dist/studio/server.js';
import { StudioAdminApi } from '../evaluation-client/dist/studio/adminApi.js';

const home = resolve(process.env.BANKSIM_EVAL_HOME || join(homedir(), '.banksim-eval'));
const port = Number(process.env.BANKSIM_LOCAL_API_PORT || 3000);
const studioPort = Number(process.env.BANKSIM_EVAL_STUDIO_PORT || 4179);
if (![port, studioPort].every(p => Number.isInteger(p) && p > 0 && p <= 65535) || port === studioPort) {
  throw new Error('Choose distinct API and Studio ports between 1 and 65535.');
}
process.umask(0o077);
mkdirSync(home, { recursive: true, mode: 0o700 });
const url = 'http://127.0.0.1:' + port;
const token = process.env.BANKSIM_LOCAL_ADMIN_TOKEN?.trim() || randomBytes(32).toString('hex');
const server = resolve(import.meta.dirname, '../dist-server/server.js');
const release = createHash('sha256').update(readFileSync(server)).digest('hex');
const child = fork(server, [], {
  env: {
    BANKSIM_ADMIN_TOKEN: token,
    BANKSIM_ENGINE_VERSION: release,
    BANKSIM_DATABASE_PATH: join(home, 'local.sqlite3'),
    BANKSIM_HOST: '127.0.0.1',
    BANKSIM_PORT: String(port),
    BANKSIM_PRIVATE_SCENARIOS_FILE: process.env.BANKSIM_PRIVATE_SCENARIOS_FILE,
    BANKSIM_REQUEST_RATE_LIMIT: '10000',
    LOG_LEVEL: 'warn',
  },
});
const startup = new AbortController();
let ready = false;
child.once('exit', () => {
  startup.abort(new Error('Local API exited during startup. Check the server error above.'));
  if (ready) {
    console.error('Local BankSim API stopped unexpectedly.');
    process.exitCode = 1;
    process.emit('SIGTERM');
  }
});
try {
  // Wait for our own process before sending a credential to the port.
  await once(child, 'message', { signal: AbortSignal.any([startup.signal, AbortSignal.timeout(30000)]) });
  const admin = new StudioAdminApi(url, token);
  const runtime = await admin.runtime();
  if (runtime.engineVersion !== release) throw new Error('Unexpected local BankSim build');
  await admin.scenarios();
  process.env.BANKSIM_LOCAL_API_URL = url;
  process.env.BANKSIM_LOCAL_ADMIN_TOKEN = token;
  delete process.env.BANKSIM_EVAL_STUDIO_ORIGIN;
  delete process.env.BANKSIM_EVAL_STUDIO_BASE_PATH;
  console.log('Local BankSim API ready at ' + url);
  await startStudio({ port: studioPort, dataDirectory: home, adminTokenEnv: 'BANKSIM_LOCAL_ADMIN_TOKEN', localServerUrl: url });
  ready = true;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { ready = false; });
  // Studio keeps the parent alive while it drains work. Closing IPC then stops the API.
  child.unref();
  child.channel.unref();
} catch (error) {
  child.kill();
  throw startup.signal.reason ?? error;
}
