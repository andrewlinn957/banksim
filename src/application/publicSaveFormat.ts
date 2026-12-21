import { ILTR_DEFAULTS } from './playerControls';
import type { PlayerSessionState, BrowserPlayerSession } from './playerSession';
import type { ReportingState } from '../domain/monthlyReportingRecord';
import { createMonthlyReportingRecord } from '../presentation/monthlyReporting';
import { encodeBrowserPlayerSessionState, decodeBrowserPlayerSessionState, assertPlayerSession, assertBrowserPlayerSession } from './sessionCodec';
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

export const compactBrowserSession = (session: PlayerSessionState<ReportingState>): BrowserPlayerSession => ({
  ...session, stateHistory: session.stateHistory.map(createMonthlyReportingRecord),
});

export const validateBrowserSession = (value: unknown): BrowserPlayerSession => {
  // Legacy IndexedDB strings and the first incremental storage format contain full history.
  const history = (value as { stateHistory?: unknown } | null)?.stateHistory;
  let session: BrowserPlayerSession;
  if (Array.isArray(history) && history.some(record => record && typeof record === 'object' && 'reportingVersion' in record)) {
    assertBrowserPlayerSession(value);
    session = value;
  } else {
    assertPlayerSession(value);
    session = compactBrowserSession(value);
    assertBrowserPlayerSession(session);
  }
  if (session.seedSchemeVersion !== SEED_SCHEME_VERSION || session.horizonMonths !== undefined ||
      !['active', 'bank_failure'].includes(session.status)) {
    throw new Error('This save is not a compatible public BankSim game.');
  }
  // Upgrade drafts after archived replay so historical session hashes remain intact.
  return Object.keys(ILTR_DEFAULTS).every(field => Object.hasOwn(session.actionForm, field))
    ? session
    : { ...session, actionForm: { ...ILTR_DEFAULTS, ...session.actionForm } };
};

export const decodeBrowserSession = (encoded: string): BrowserPlayerSession =>
  validateBrowserSession(decodeBrowserPlayerSessionState(encoded));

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

export const compressGameSave = async (session: PlayerSessionState<ReportingState>): Promise<ArrayBuffer> => {
  const blob = new Blob([encodeBrowserPlayerSessionState(validateBrowserSession(session))]);
  if (blob.size > MAX_EXPANDED_SAVE_BYTES) throw new Error('Game save exceeds the online size limit.');
  return readSaveBytes(blob.stream().pipeThrough(new CompressionStream('gzip')), MAX_COMPRESSED_SAVE_BYTES);
};

export const expandGameSave = async (bytes: ArrayBuffer): Promise<BrowserPlayerSession> => {
  if (bytes.byteLength > MAX_COMPRESSED_SAVE_BYTES) throw new Error('Game save exceeds the size limit.');
  const expanded = await readSaveBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), MAX_EXPANDED_SAVE_BYTES);
  return decodeBrowserSession(new TextDecoder('utf-8', { fatal: true }).decode(expanded));
};
