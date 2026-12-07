import { useEffect, useState } from 'react';
import type { PlayerSessionState, BrowserPlayerSession } from '../application/playerSession';
import { isMonthlyReportingRecord, type MonthlyReportingRecord, type ReportingState } from '../domain/monthlyReportingRecord';
import { decodeBrowserSession, validateBrowserSession } from '../application/publicSaveFormat';
import { ReplaySaveBuilder, type LoadedBrowserSession } from '../application/productionReplaySave';
import { compressReplaySave, type SparseMonth } from '../application/replaySavePrototype';
import { decodePortableSave } from './publicSaveClient';

const DATABASE = 'banksim-browser-saves';
const STORE = 'games';
const HISTORY = 'history';
const ACTIVE = 'active';
const LIVE = 'live';
const REPLAY = 'replay';
const FORMAT = 2;

interface Manifest {
  format: typeof FORMAT;
  commit: string;
  count: number;
  replay?: true;
}
type LiveSession = Omit<BrowserPlayerSession, 'stateHistory'>;
type Head = string | Manifest | undefined;
let database: Promise<IDBDatabase> | undefined;
let pendingWrite: Promise<void> = Promise.resolve();
let observedHead: Head;
let committedHistory: readonly MonthlyReportingRecord[] = [];
let committedLabel: string | undefined;
const replayBuilder = new ReplaySaveBuilder();

const isManifest = (value: unknown): value is Manifest => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<Manifest>;
  return record.format === FORMAT && typeof record.commit === 'string' &&
    Number.isSafeInteger(record.count) && Number(record.count) >= 1;
};
const sameHead = (a: unknown, b: Head): boolean =>
  isManifest(a) && isManifest(b) ? a.commit === b.commit : a === b;
const label = (session: BrowserPlayerSession): string => {
  const month = session.bankState.time.step - session.openingState.time.step;
  const date = session.bankState.time.date.toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  return 'month ' + month + ' (' + date + ')';
};

const openDatabase = (): Promise<IDBDatabase> => {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      if (!globalThis.indexedDB) { reject(new Error('Browser storage is unavailable.')); return; }
      const request = indexedDB.open(DATABASE, FORMAT);
      let blocked = false;
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
        if (!request.result.objectStoreNames.contains(HISTORY)) request.result.createObjectStore(HISTORY);
      };
      request.onerror = () => reject(request.error ?? new Error('Cannot open browser storage.'));
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Browser storage is blocked by another tab. Close other BankSim tabs and reload.'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
};

export const loadBrowserGame = async (): Promise<LoadedBrowserSession | undefined> => {
  await pendingWrite;
  const db = await openDatabase();
  const records = await new Promise<{ head: unknown; live?: unknown; history?: unknown[]; replay?: unknown }>((resolve, reject) => {
    const tx = db.transaction([STORE, HISTORY], 'readonly');
    const result: { head: unknown; live?: unknown; history?: unknown[]; replay?: unknown } = { head: undefined };
    const req = tx.objectStore(STORE).get(ACTIVE);
    req.onsuccess = () => {
      result.head = req.result;
      if (isManifest(req.result) && req.result.replay === true) {
        const replay = tx.objectStore(STORE).get(REPLAY);
        replay.onsuccess = () => { result.replay = replay.result; };
      } else if (isManifest(req.result)) {
        const live = tx.objectStore(STORE).get(LIVE);
        live.onsuccess = () => { result.live = live.result; };
        const history = tx.objectStore(HISTORY).getAll();
        history.onsuccess = () => { result.history = history.result; };
      }
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error('Browser save read was aborted.'));
    tx.onerror = () => reject(tx.error ?? new Error('Browser save read failed.'));
  });
  committedHistory = [];
  committedLabel = undefined;
  const head = records.head;
  if (head === undefined) { observedHead = undefined; return undefined; }
  if (typeof head === 'string') {
    // Leave the legacy string in place until the replacement transaction commits.
    observedHead = head;
    const session = decodeBrowserSession(head);
    committedLabel = label(session);
    return session;
  }
  if (!isManifest(head)) throw new Error('Unrecognised browser save format.');
  observedHead = head;
  if (head.replay === true) {
    if (!(records.replay instanceof ArrayBuffer)) throw new Error('Browser replay save is missing.');
    const session = await decodePortableSave(records.replay);
    if (session.stateHistory.length !== head.count) throw new Error('Browser replay history is incomplete.');
    committedLabel = label(session);
    return session;
  }
  if (!records.live || !records.history || records.history.length !== head.count) {
    throw new Error('Browser save history is incomplete.');
  }
  const session = validateBrowserSession({ ...(records.live as LiveSession), stateHistory: records.history } as PlayerSessionState<ReportingState>);
  committedHistory = records.history.every(record => record && typeof record === 'object' && isMonthlyReportingRecord(record as ReportingState)) ? session.stateHistory : [];
  committedLabel = label(session);
  return session;
};

// The manifest, current session and any new immutable historical months commit together.
// Comparing the previous manifest inside the transaction prevents a stale tab overwriting a newer game.
export const saveBrowserGame = (input: PlayerSessionState<ReportingState>, sparse?: SparseMonth[]): Promise<void> => {
  const write = pendingWrite.catch(() => {}).then(async () => {
    const session = validateBrowserSession(input);
    const db = await openDatabase();
    const replay = await replayBuilder.build(session, sparse);
    const replayBytes = replay ? await compressReplaySave(replay) : undefined;
    const { stateHistory, ...live } = session;
    const manifest: Manifest = {
      format: FORMAT,
      commit: globalThis.crypto.randomUUID(),
      count: stateHistory.length,
      ...(replayBytes ? { replay: true as const } : {}),
    };
    const previous = observedHead;
    // Reuse only the actual immutable history objects observed in this tab. An imported
    // save can have the same run ID and step numbers but a different history.
    const append = !replayBytes && isManifest(previous) && !previous.replay && committedHistory.length === previous.count &&
      committedHistory.length <= stateHistory.length &&
      committedHistory.every((state, index) => state === stateHistory[index]);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE, HISTORY], 'readwrite');
      const games = tx.objectStore(STORE);
      const history = tx.objectStore(HISTORY);
      let failure: unknown;
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('Browser save was aborted.'));
      tx.onerror = () => { /* request errors abort the transaction; report through onabort */ };
      const req = games.get(ACTIVE);
      req.onsuccess = () => {
        try {
          if (!sameHead(req.result, previous)) {
            throw new Error('Another tab changed the browser save. Reload BankSim before saving again.');
          }
          if (replayBytes) {
            // The replay, its manifest and removal of obsolete snapshot records
            // are one transaction. A failed write leaves the previous game intact.
            if (!isManifest(previous) || !previous.replay) { history.clear(); games.delete(LIVE); }
            games.put(replayBytes, REPLAY);
          } else {
            if (!append) history.clear();
            for (let i = append ? committedHistory.length : 0; i < stateHistory.length; i++) {
              history.put(stateHistory[i], i);
            }
            games.put(live satisfies LiveSession, LIVE);
            if (isManifest(previous) && previous.replay) games.delete(REPLAY);
          }
          games.put(manifest, ACTIVE);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
    observedHead = manifest;
    committedHistory = replayBytes ? [] : stateHistory;
    committedLabel = label(session);
  });
  pendingWrite = write.catch(() => {});
  return write;
};

const lastCommitted = () => committedLabel ? ' Last committed: ' + committedLabel + '.' : ' No confirmed browser save.';

export const useBrowserAutosave = (session: BrowserPlayerSession, sparse?: SparseMonth[]): string => {
  const [status, setStatus] = useState('Saving to this browser…' + lastCommitted());
  useEffect(() => {
    let active = true;
    setStatus('Saving to this browser…' + lastCommitted());
    void saveBrowserGame(session, sparse).then(
      () => { if (active) setStatus('Game autosaved in this browser.' + lastCommitted()); },
      (error: unknown) => {
        if (active) setStatus('Autosave failed. ' + (error instanceof Error ? error.message : 'Browser storage may be full or unavailable.') + lastCommitted());
      },
    );
    return () => { active = false; };
  }, [session, sparse]);
  return status;
};
