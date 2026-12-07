import type { BrowserPlayerSession } from '../application/playerSession';
import { encodeProductionSave, decodeProductionSave, type LoadedBrowserSession } from '../application/productionReplaySave';
import type { SparseMonth } from '../application/replaySavePrototype';
import { formatSaveCode, normalizeSaveCode, readSaveBytes, MAX_COMPRESSED_SAVE_BYTES } from '../application/publicSaveFormat';

// A same-origin development endpoint also lets browser tests exercise the actual UI contract.
const base = (import.meta.env.VITE_BANKSIM_SAVE_API_URL || (import.meta.env.DEV ? '/api/public-saves' : '')).replace(/\/+$/, '');
export const onlineSavesAvailable = Boolean(base);
const request = async (path: string, body: BodyInit, contentType: string): Promise<Response> => {
  if (!base) throw new Error('The online save service is not configured. Browser autosave is still available.');
  const response = await fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': contentType }, body, cache: 'no-store', credentials: 'omit',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    if (response.status === 404) throw new Error('Save code not found or expired.');
    if (response.status === 413) throw new Error('This game exceeds the online save size limit.');
    if (response.status === 429 || response.status === 507) throw new Error('Online save capacity is temporarily unavailable.');
    throw new Error('The online save service could not complete the request.');
  }
  return response;
};


type CodecRequest = { kind: 'compress'; session: BrowserPlayerSession; sparse?: SparseMonth[] } | { kind: 'expand'; bytes: ArrayBuffer };
type CodecResponse = { ok: true; result: ArrayBuffer | LoadedBrowserSession } | { ok: false; error: string };

// Only explicit portable-save operations transfer the compact session to the worker.
// Browser autosaves use native IndexedDB records and do not clone the historical diary.
const runCodec = <T extends ArrayBuffer | LoadedBrowserSession>(message: CodecRequest, fallback: () => Promise<T>, transfer: Transferable[] = []): Promise<T> => {
  if (typeof Worker === 'undefined') return fallback();
  let worker: Worker;
  try { worker = new Worker(new URL('./publicSaveWorker.ts', import.meta.url), { type: 'module' }); }
  catch { return fallback(); }
  return new Promise<T>((resolve, reject) => {
    const finish = () => worker.terminate();
    worker.onmessage = (event: MessageEvent<CodecResponse>) => {
      finish();
      if (event.data.ok === true) resolve(event.data.result as T);
      else reject(new Error(event.data.error));
    };
    worker.onerror = event => { finish(); reject(new Error(event.message || 'Unable to process the online save.')); };
    worker.onmessageerror = () => { finish(); reject(new Error('Unable to read the online save worker response.')); };
    try { worker.postMessage(message, transfer); }
    catch (error) { finish(); reject(error); }
  });
};

export const encodePortableSave = (session: BrowserPlayerSession, sparse?: SparseMonth[]) =>
  runCodec<ArrayBuffer>({ kind: 'compress', session, sparse }, () => encodeProductionSave(session, sparse));
export const decodePortableSave = (bytes: ArrayBuffer) =>
  runCodec<LoadedBrowserSession>({ kind: 'expand', bytes }, () => decodeProductionSave(bytes), [bytes]);

export const createOnlineSave = async (session: BrowserPlayerSession, sparse?: SparseMonth[]): Promise<string> => {
  const response = await request('/v1/saves', await encodePortableSave(session, sparse), 'application/octet-stream');
  const data = await response.json();
  if (typeof data.code !== 'string') throw new Error('Invalid response from the save service.');
  return formatSaveCode(data.code);
};

export const loadOnlineSave = async (input: string): Promise<LoadedBrowserSession> => {
  const code = normalizeSaveCode(input);
  if (!code) throw new Error('Enter a valid BankSim save code.');
  const response = await request('/v1/saves/load', JSON.stringify({ code }), 'application/json');
  if (!response.body) throw new Error('The save is empty.');
  const bytes = await readSaveBytes(response.body, MAX_COMPRESSED_SAVE_BYTES);
  return decodePortableSave(bytes);
};
