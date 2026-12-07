import type { MessageDestination } from './types';

/**
 * Offline persistence for outgoing chat messages, resumable media jobs and
 * drafts.
 *
 * Everything is keyed by the signed-in user (and peer for drafts) so one
 * account can never read another account's pending data, and so clearing local
 * data is a simple per-user operation. IndexedDB survives reloads, which makes
 * queued messages idempotent: the same `clientId` is replayed to the server
 * after a reconnect instead of creating a duplicate.
 *
 * If IndexedDB is unavailable (private browsing, quota errors, disabled
 * storage) the helpers silently fall back to in-memory maps. The app keeps
 * working for the current session, and these functions never throw.
 */

export type OutboxStatus = 'queued' | 'sending' | 'failed';

export type OutboxMessage = {
  clientId: string;
  content: string;
  destination: MessageDestination;
  replyToId: string | null;
  attachmentId: string | null;
  createdAt: string;
  status: OutboxStatus;
  attempts: number;
  lastError?: string;
};

export type MediaJob = {
  clientId: string;
  fileName: string;
  mimeType: string;
  size: number;
  lastModified: number;
  caption: string;
  replyToId: string | null;
  uploadId: string | null;
  uploadedBytes: number;
  totalBytes: number;
  createdAt: string;
  status: 'queued' | 'uploading' | 'failed';
  error?: string;
};

export type StoredMediaJob = MediaJob & { blob: Blob };

const DB_NAME = 'private-duo-offline';
const DB_VERSION = 1;
const OUTBOX_STORE = 'outbox';
const MEDIA_STORE = 'media';
/** Reserved for small per-user message snapshots; kept in the same DB. */
const MESSAGES_STORE = 'messages';
const DRAFT_PREFIX = 'duo.draft.';

type StoreName = typeof OUTBOX_STORE | typeof MEDIA_STORE | typeof MESSAGES_STORE;
type OutboxRecord = OutboxMessage & { key: string; userId: string };
type MediaRecord = StoredMediaJob & { key: string; userId: string };

// Mirrors every write so a failed IndexedDB request still leaves a usable
// current-session copy.
const outboxMemory = new Map<string, OutboxRecord>();
const mediaMemory = new Map<string, MediaRecord>();

let dbPromise: Promise<IDBDatabase | null> | null = null;

const recordKey = (userId: string, clientId: string) => `${userId}:${clientId}`;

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
      console.warn('[outbox] IndexedDB is unavailable; using memory only.', error);
      resolve(null);
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of [OUTBOX_STORE, MEDIA_STORE, MESSAGES_STORE]) {
        if (!db.objectStoreNames.contains(store)) {
          db.createObjectStore(store, { keyPath: 'key' });
        }
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgrading the schema should release this connection.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      console.warn('[outbox] IndexedDB could not be opened; using memory only.', request.error);
      resolve(null);
    };
    request.onblocked = () => {
      console.warn('[outbox] IndexedDB upgrade is blocked by another tab; using memory only.');
      resolve(null);
    };
  });

  return dbPromise;
}

type IdbResult<T> = { ok: true; value: T } | { ok: false };

async function idbRequest<T>(
  storeName: StoreName,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<IdbResult<T>> {
  const db = await openDb();
  if (!db) return { ok: false };

  try {
    const value = await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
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

      // Resolve on completion so a failed/aborted transaction is never
      // mistaken for a successful write.
      transaction.oncomplete = () => resolve(hasResult ? result : (undefined as T));
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    return { ok: true, value };
  } catch (error) {
    console.warn(`[outbox] IndexedDB request failed on "${storeName}".`, error);
    return { ok: false };
  }
}

/** Deletes every record belonging to one user without touching other users. */
async function clearStoreForUser(storeName: StoreName, userId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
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
    console.warn(`[outbox] Could not clear "${storeName}" for the user.`, error);
  }
}

function withoutStorageFields(record: OutboxRecord): OutboxMessage {
  const { key, userId, ...message } = record;
  void key;
  void userId;
  return message;
}

function withoutMediaStorageFields(record: MediaRecord): StoredMediaJob {
  const { key, userId, ...job } = record;
  void key;
  void userId;
  return job;
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** UUID for server-side idempotency; falls back for very old browsers. */
export function createClientId(): string {
  try {
    const maybeCrypto =
      typeof crypto !== 'undefined'
        ? (crypto as Crypto & { randomUUID?: () => string })
        : null;
    const uuid = maybeCrypto?.randomUUID?.();
    if (uuid) return uuid;
  } catch {
    // Fall through to the timestamp-based id.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

export async function listOutbox(userId: string): Promise<OutboxMessage[]> {
  if (!isUsable(userId)) return [];

  const result = await idbRequest<OutboxRecord[]>(OUTBOX_STORE, 'readonly', (store) =>
    store.getAll() as IDBRequest<OutboxRecord[]>
  );
  const byKey = new Map<string, OutboxRecord>();
  if (result.ok) {
    for (const record of result.value) {
      if (record.userId === userId) byKey.set(record.key, record);
    }
  }
  // Overlay session writes: memory mirrors every write, so it is at least as
  // fresh as IndexedDB and keeps entries whose write failed visible.
  for (const record of outboxMemory.values()) {
    if (record.userId === userId) byKey.set(record.key, record);
  }
  const records = Array.from(byKey.values());

  return records
    .sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) || a.clientId.localeCompare(b.clientId)
    )
    .map(withoutStorageFields);
}

export async function putOutbox(userId: string, entry: OutboxMessage): Promise<void> {
  if (!isUsable(userId) || !isUsable(entry.clientId)) return;

  const key = recordKey(userId, entry.clientId);
  const record: OutboxRecord = { ...entry, key, userId };
  outboxMemory.set(key, record);
  await idbRequest<IDBValidKey>(OUTBOX_STORE, 'readwrite', (store) =>
    store.put(record) as IDBRequest<IDBValidKey>
  );
}

export async function patchOutbox(
  userId: string,
  clientId: string,
  patch: Partial<OutboxMessage>
): Promise<void> {
  if (!isUsable(userId) || !isUsable(clientId)) return;

  const key = recordKey(userId, clientId);
  const result = await idbRequest<OutboxRecord | undefined>(OUTBOX_STORE, 'readonly', (store) =>
    store.get(key) as IDBRequest<OutboxRecord | undefined>
  );
  const existing = outboxMemory.get(key) ?? (result.ok ? result.value : undefined);
  if (!existing) return;

  // Never let a patch change the identity/key of the record.
  const record: OutboxRecord = {
    ...existing,
    ...patch,
    clientId: existing.clientId,
    key,
    userId
  };
  outboxMemory.set(key, record);
  await idbRequest<IDBValidKey>(OUTBOX_STORE, 'readwrite', (store) =>
    store.put(record) as IDBRequest<IDBValidKey>
  );
}

export async function deleteOutbox(userId: string, clientId: string): Promise<void> {
  if (!isUsable(userId) || !isUsable(clientId)) return;

  const key = recordKey(userId, clientId);
  outboxMemory.delete(key);
  await idbRequest<undefined>(OUTBOX_STORE, 'readwrite', (store) =>
    store.delete(key) as IDBRequest<undefined>
  );
}

export async function clearOutbox(userId: string): Promise<void> {
  if (!isUsable(userId)) return;

  for (const [key, record] of outboxMemory) {
    if (record.userId === userId) outboxMemory.delete(key);
  }
  await clearStoreForUser(OUTBOX_STORE, userId);
}

export async function listMediaJobs(userId: string): Promise<StoredMediaJob[]> {
  if (!isUsable(userId)) return [];

  const result = await idbRequest<MediaRecord[]>(MEDIA_STORE, 'readonly', (store) =>
    store.getAll() as IDBRequest<MediaRecord[]>
  );
  const byKey = new Map<string, MediaRecord>();
  if (result.ok) {
    for (const record of result.value) {
      if (record.userId === userId) byKey.set(record.key, record);
    }
  }
  // Overlay session writes so the latest upload progress/status wins even if
  // the corresponding IndexedDB write failed.
  for (const record of mediaMemory.values()) {
    if (record.userId === userId) byKey.set(record.key, record);
  }
  const records = Array.from(byKey.values());

  return records
    .sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) || a.clientId.localeCompare(b.clientId)
    )
    .map(withoutMediaStorageFields);
}

export async function putMediaJob(userId: string, job: StoredMediaJob): Promise<void> {
  if (!isUsable(userId) || !isUsable(job.clientId)) return;

  const key = recordKey(userId, job.clientId);
  const record: MediaRecord = { ...job, key, userId };
  mediaMemory.set(key, record);
  await idbRequest<IDBValidKey>(MEDIA_STORE, 'readwrite', (store) =>
    store.put(record) as IDBRequest<IDBValidKey>
  );
}

export async function patchMediaJob(
  userId: string,
  clientId: string,
  patch: Partial<MediaJob>
): Promise<void> {
  if (!isUsable(userId) || !isUsable(clientId)) return;

  const key = recordKey(userId, clientId);
  const result = await idbRequest<MediaRecord | undefined>(MEDIA_STORE, 'readonly', (store) =>
    store.get(key) as IDBRequest<MediaRecord | undefined>
  );
  const existing = mediaMemory.get(key) ?? (result.ok ? result.value : undefined);
  if (!existing) return;

  // The Blob is preserved: only metadata/status changes are patched.
  const record: MediaRecord = {
    ...existing,
    ...patch,
    clientId: existing.clientId,
    key,
    userId
  };
  mediaMemory.set(key, record);
  await idbRequest<IDBValidKey>(MEDIA_STORE, 'readwrite', (store) =>
    store.put(record) as IDBRequest<IDBValidKey>
  );
}

export async function deleteMediaJob(userId: string, clientId: string): Promise<void> {
  if (!isUsable(userId) || !isUsable(clientId)) return;

  const key = recordKey(userId, clientId);
  mediaMemory.delete(key);
  await idbRequest<undefined>(MEDIA_STORE, 'readwrite', (store) =>
    store.delete(key) as IDBRequest<undefined>
  );
}

export async function clearMediaJobs(userId: string): Promise<void> {
  if (!isUsable(userId)) return;

  for (const [key, record] of mediaMemory) {
    if (record.userId === userId) mediaMemory.delete(key);
  }
  await clearStoreForUser(MEDIA_STORE, userId);
}

// Drafts are tiny and synchronous, so localStorage keeps typing cheap. The key
// includes both users, so a draft is only ever shown in the correct thread.
export function draftKey(userId: string, peerId: string): string {
  return `${DRAFT_PREFIX}${userId}.${peerId}`;
}

export function loadDraft(userId: string, peerId: string): string {
  const storage = getLocalStorage();
  if (!storage || !isUsable(userId) || !isUsable(peerId)) return '';
  try {
    return storage.getItem(draftKey(userId, peerId)) ?? '';
  } catch (error) {
    console.warn('[outbox] Could not read the saved draft.', error);
    return '';
  }
}

export function saveDraft(userId: string, peerId: string, value: string): void {
  if (!isUsable(userId) || !isUsable(peerId)) return;
  if (value === '') {
    clearDraft(userId, peerId);
    return;
  }
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(draftKey(userId, peerId), value);
  } catch (error) {
    console.warn('[outbox] Could not save the draft.', error);
  }
}

export function clearDraft(userId: string, peerId: string): void {
  const storage = getLocalStorage();
  if (!storage || !isUsable(userId) || !isUsable(peerId)) return;
  try {
    storage.removeItem(draftKey(userId, peerId));
  } catch (error) {
    console.warn('[outbox] Could not clear the draft.', error);
  }
}

/** Wipes every offline trace for one user: outbox, media blobs and drafts. */
export async function clearAllLocal(userId: string): Promise<void> {
  if (!isUsable(userId)) return;

  await Promise.allSettled([clearOutbox(userId), clearMediaJobs(userId)]);
  // Reserved store; clear it too so `clearAllLocal` is truly exhaustive.
  await clearStoreForUser(MESSAGES_STORE, userId);

  const storage = getLocalStorage();
  if (!storage) return;
  const prefix = `${DRAFT_PREFIX}${userId}.`;
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch (error) {
    console.warn('[outbox] Could not clear saved drafts.', error);
  }
}
