import type { Message } from './types';

/**
 * Local cache of recent conversation messages.
 *
 * This is a privacy-sensitive app, so the cache lives in its own IndexedDB
 * database, is keyed by `${userId}:${peerId}`, and only ever contains CHAT
 * messages. Storing a bounded window keeps offline startup fast while limiting
 * how much private text stays on the device.
 *
 * IndexedDB may be disabled or throw (private mode, quota). In that case we
 * keep a current-session in-memory copy instead. These functions never throw.
 */

const DB_NAME = 'private-duo-chat-cache';
const DB_VERSION = 1;
const STORE = 'messages';
const MAX_CACHED_MESSAGES = 1500;

type CacheRecord = {
  key: string;
  userId: string;
  peerId: string;
  updatedAt: string;
  messages: Message[];
};

const memoryCache = new Map<string, CacheRecord>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

const cacheKey = (userId: string, peerId: string) => `${userId}:${peerId}`;

function isUsable(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      console.warn('[chatCache] IndexedDB is unavailable; using memory only.', error);
      resolve(null);
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      console.warn('[chatCache] IndexedDB could not be opened; using memory only.', request.error);
      resolve(null);
    };
    request.onblocked = () => {
      console.warn('[chatCache] IndexedDB upgrade is blocked by another tab; using memory only.');
      resolve(null);
    };
  });

  return dbPromise;
}

type IdbResult<T> = { ok: true; value: T } | { ok: false };

async function idbRequest<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<IdbResult<T>> {
  const db = await openDb();
  if (!db) return { ok: false };

  try {
    const value = await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const store = transaction.objectStore(STORE);
      let result: T;
      let hasResult = false;

      try {
        const request = run(store);
        request.onsuccess = () => {
          result = request.result;
          hasResult = true;
        };
        request.onerror = () => reject(request.error);
      } catch (error) {
        reject(error);
        return;
      }

      // Resolve only when the transaction commits, so aborted writes are not
      // reported as successful.
      transaction.oncomplete = () => resolve(hasResult ? result : (undefined as T));
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    return { ok: true, value };
  } catch (error) {
    console.warn('[chatCache] IndexedDB request failed; using memory only.', error);
    return { ok: false };
  }
}

function isChatMessage(value: unknown): value is Message {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<Message>;
  return (
    typeof message.id === 'string' &&
    typeof message.content === 'string' &&
    typeof message.senderId === 'string' &&
    typeof message.createdAt === 'string' &&
    message.destination === 'CHAT'
  );
}

export async function loadCachedMessages(userId: string, peerId: string): Promise<Message[]> {
  if (!isUsable(userId) || !isUsable(peerId)) return [];

  const key = cacheKey(userId, peerId);
  const result = await idbRequest<CacheRecord | undefined>('readonly', (store) =>
    store.get(key) as IDBRequest<CacheRecord | undefined>
  );
  const record = memoryCache.get(key) ?? (result.ok ? result.value : undefined);
  if (!record || !Array.isArray(record.messages)) return [];

  // Re-validate on read: old data or a partial write must never leak a
  // GAME-destination message into the chat view.
  return record.messages.filter(isChatMessage);
}

export async function saveCachedMessages(
  userId: string,
  peerId: string,
  messages: Message[]
): Promise<void> {
  if (!isUsable(userId) || !isUsable(peerId) || !Array.isArray(messages)) return;

  const key = cacheKey(userId, peerId);
  try {
    // Plain JSON makes the payload guaranteed structured-clone safe and strips
    // anything that is not a serialisable field. Blobs are never included.
    const plain = JSON.parse(
      JSON.stringify(messages.filter((message) => message.destination === 'CHAT'))
    ) as Message[];
    plain.sort(
      (a, b) =>
        (a.createdAt || '').localeCompare(b.createdAt || '') ||
        (a.id || '').localeCompare(b.id || '')
    );
    const newest = plain.slice(-MAX_CACHED_MESSAGES);

    const record: CacheRecord = {
      key,
      userId,
      peerId,
      updatedAt: new Date().toISOString(),
      messages: newest
    };
    memoryCache.set(key, record);
    await idbRequest<IDBValidKey>('readwrite', (store) =>
      store.put(record) as IDBRequest<IDBValidKey>
    );
  } catch (error) {
    console.warn('[chatCache] Could not save cached messages.', error);
  }
}

export async function clearCachedMessages(userId: string, peerId: string): Promise<void> {
  if (!isUsable(userId) || !isUsable(peerId)) return;

  const key = cacheKey(userId, peerId);
  memoryCache.delete(key);
  await idbRequest<undefined>('readwrite', (store) =>
    store.delete(key) as IDBRequest<undefined>
  );
}

/** Removes every conversation cached for one user, leaving other users alone. */
export async function clearAllChatCache(userId: string): Promise<void> {
  if (!isUsable(userId)) return;

  for (const [key, record] of memoryCache) {
    if (record.userId === userId) memoryCache.delete(key);
  }

  const db = await openDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, 'readwrite');
      const store = transaction.objectStore(STORE);
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const value = cursor.value as { userId?: string } | undefined;
        if (value?.userId === userId) cursor.delete();
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch (error) {
    console.warn('[chatCache] Could not clear the cache for the user.', error);
  }
}
