import type { PlayerSessionState } from './playerSession';
import { encodePlayerSessionState, decodePlayerSessionState, assertPlayerSession } from './sessionCodec';
import { SEED_SCHEME_VERSION } from '../engine/seedScheme';

export const MAX_COMPRESSED_SAVE_BYTES = 8 * 1024 * 1024;
export const MAX_EXPANDED_SAVE_BYTES = 128 * 1024 * 1024;
export const SAVE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const SAVE_CODE_LENGTH = 20;
export const SAVE_RETENTION_DAYS = 365;

export const normalizeSaveCode = (value: string): string | null => {
  const raw = value.toUpperCase().replace(/[\s-]/g, '');
  const code = raw.startsWith('BS') && raw.length === SAVE_CODE_LENGTH + 2 ? raw.slice(2) : raw;
  return code.length === SAVE_CODE_LENGTH && [...code].every(c => SAVE_CODE_ALPHABET.includes(c)) ? code : null;
};

export const formatSaveCode = (value: string): string => {
  const code = normalizeSaveCode(value);
  if (!code) throw new Error('Invalid BankSim save code.');
  return 'BS-' + code.match(/.{4}/g)!.join('-');
};

export const validateBrowserSession = (session: unknown): PlayerSessionState => {
  assertPlayerSession(session);
  if (session.seedSchemeVersion !== SEED_SCHEME_VERSION || session.horizonMonths !== undefined ||
      !['active', 'bank_failure'].includes(session.status)) {
    throw new Error('This save is not a compatible public BankSim game.');
  }
  return session;
};

export const decodeBrowserSession = (encoded: string): PlayerSessionState =>
  validateBrowserSession(decodePlayerSessionState(encoded));

// Read bounded streams rather than accepting an arbitrary decompressed payload into memory.
export const readSaveBytes = async (stream: ReadableStream<Uint8Array>, limit: number): Promise<ArrayBuffer> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { await reader.cancel(); throw new Error('Game save exceeds the size limit.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes.buffer;
};

export const compressGameSave = async (session: PlayerSessionState): Promise<ArrayBuffer> => {
  const blob = new Blob([encodePlayerSessionState(session)]);
  if (blob.size > MAX_EXPANDED_SAVE_BYTES) throw new Error('Game save exceeds the online size limit.');
  return readSaveBytes(blob.stream().pipeThrough(new CompressionStream('gzip')), MAX_COMPRESSED_SAVE_BYTES);
};

export const expandGameSave = async (bytes: ArrayBuffer): Promise<PlayerSessionState> => {
  if (bytes.byteLength > MAX_COMPRESSED_SAVE_BYTES) throw new Error('Game save exceeds the size limit.');
  const expanded = await readSaveBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), MAX_EXPANDED_SAVE_BYTES);
  return decodeBrowserSession(new TextDecoder('utf-8', { fatal: true }).decode(expanded));
};
