// The copy of the signed-in user's data kept on this device (IndexedDB) in
// offline mode (see offlineMode.ts). Only written after "Set for offline";
// edits made in offline mode are remembered here until "Set to online".

const DB_NAME = 'adventure-planner-offline';
const STORE = 'kv';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        console.warn('Offline storage unavailable:', request.error);
        resolve(null);
      };
    } catch (error) {
      console.warn('Offline storage unavailable:', error);
      resolve(null);
    }
  });
  return dbPromise;
}

export async function offlineGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  if (!db) return undefined;
  return new Promise(resolve => {
    try {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

export async function offlineSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const transaction = db.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).put(value, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => {
        console.warn('Failed to save offline copy:', key, transaction.error);
        resolve();
      };
    } catch (error) {
      console.warn('Failed to save offline copy:', key, error);
      resolve();
    }
  });
}

/** Removes everything stored for one user (on sign out, or leaving offline mode). */
export async function offlineClearUser(userId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const transaction = db.transaction(STORE, 'readwrite');
      const store = transaction.objectStore(STORE);
      const request = store.getAllKeys();
      request.onsuccess = () => {
        for (const key of request.result) {
          if (typeof key === 'string' && key.endsWith(`:${userId}`)) store.delete(key);
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export const offlineKeys = {
  trips: (userId: string) => `trips:${userId}`,
  /** Each trip as Supabase had it when set for offline: id -> Trip. */
  baseTrips: (userId: string) => `base-trips:${userId}`,
  /** Ids of trips edited in offline mode. */
  pendingTrips: (userId: string) => `pending-trips:${userId}`,
  gear: (userId: string) => `gear:${userId}`,
  baseGear: (userId: string) => `base-gear:${userId}`,
  pendingGear: (userId: string) => `pending-gear:${userId}`,
  deletedGear: (userId: string) => `deleted-gear:${userId}`,
  checklists: (userId: string) => `checklists:${userId}`,
  baseChecklists: (userId: string) => `base-checklists:${userId}`,
  pendingChecklists: (userId: string) => `pending-checklists:${userId}`,
  /** Each trip's linked checklists and check marks: tripId -> TripChecklist[]. */
  tripChecklists: (userId: string) => `trip-checklists:${userId}`,
  /** Checklist actions (ticks, links, deletes) waiting to be sent. */
  checklistOutbox: (userId: string) => `checklist-outbox:${userId}`,
};

/**
 * True when an error means the request never reached the server (no
 * connection, DNS failure, captive portal), as opposed to the server
 * refusing it. Those are kept and retried instead of shown as failures.
 */
export function isNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!error) return false;
  const message = typeof error === 'object' && error && 'message' in error ? String((error as { message: unknown }).message) : String(error);
  const name = typeof error === 'object' && error && 'name' in error ? String((error as { name: unknown }).name) : '';
  return name === 'AuthRetryableFetchError'
    || /Failed to fetch|NetworkError|Load failed|Network request failed|fetch failed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK/i.test(message);
}

export const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

/** A message for an action that needs a connection, or the server's error. */
export function describeError(error: unknown): string {
  if (isNetworkError(error)) return "Can't reach the server. Try again once you're connected.";
  if (typeof error === 'object' && error && 'message' in error) return String((error as { message: unknown }).message);
  return String(error);
}
