import type { PlayerSessionState } from '../application/playerSession';
import { compressGameSave, expandGameSave, formatSaveCode, normalizeSaveCode, readSaveBytes, MAX_COMPRESSED_SAVE_BYTES } from '../application/publicSaveFormat';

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

export const createOnlineSave = async (session: PlayerSessionState): Promise<string> => {
  const response = await request('/v1/saves', await compressGameSave(session), 'application/octet-stream');
  const data = await response.json();
  if (typeof data.code !== 'string') throw new Error('Invalid response from the save service.');
  return formatSaveCode(data.code);
};

export const loadOnlineSave = async (input: string): Promise<PlayerSessionState> => {
  const code = normalizeSaveCode(input);
  if (!code) throw new Error('Enter a valid BankSim save code.');
  const response = await request('/v1/saves/load', JSON.stringify({ code }), 'application/json');
  if (!response.body) throw new Error('The save is empty.');
  return expandGameSave(await readSaveBytes(response.body, MAX_COMPRESSED_SAVE_BYTES));
};
