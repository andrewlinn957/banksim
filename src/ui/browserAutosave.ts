import { useEffect, useState } from 'react';
import type { PlayerSessionState } from '../application/playerSession';
import { encodePlayerSessionState } from '../application/sessionCodec';
import { decodeBrowserSession } from '../application/publicSaveFormat';

const DATABASE = 'banksim-browser-saves';
const STORE = 'games';
const ACTIVE = 'active';
let database: Promise<IDBDatabase> | undefined;
let pendingWrite: Promise<void> = Promise.resolve();

const openDatabase = (): Promise<IDBDatabase> => {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      if (!globalThis.indexedDB) { reject(new Error('Browser storage is unavailable.')); return; }
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onerror = () => reject(request.error ?? new Error('Cannot open browser storage.'));
      request.onblocked = () => reject(new Error('Browser storage is blocked by another tab.'));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
};

export const loadBrowserGame = async (): Promise<PlayerSessionState | undefined> => {
  await pendingWrite;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(ACTIVE);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      try {
        resolve(req.result === undefined ? undefined : decodeBrowserSession(req.result));
      } catch (error) { reject(error); }
    };
  });
};

// Serialize writes so an older asynchronous save cannot overwrite a later load or new game.
export const saveBrowserGame = (session: PlayerSessionState): Promise<void> => {
  const write = pendingWrite.catch(() => {}).then(async () => {
    const db = await openDatabase();
    const encoded = encodePlayerSessionState(session);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(encoded, ACTIVE);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Browser save was aborted.'));
      tx.onerror = () => reject(tx.error ?? new Error('Browser save failed.'));
    });
  });
  pendingWrite = write.catch(() => {});
  return write;
};

export const useBrowserAutosave = (session: PlayerSessionState): string => {
  const [status, setStatus] = useState('Saving to this browser…');
  useEffect(() => {
    let active = true;
    setStatus('Saving to this browser…');
    void saveBrowserGame(session).then(
      () => { if (active) setStatus('Game autosaved in this browser.'); },
      () => { if (active) setStatus('Autosave failed. Browser storage may be full or unavailable.'); },
    );
    return () => { active = false; };
  }, [session]);
  return status;
};
