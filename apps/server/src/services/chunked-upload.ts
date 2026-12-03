import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { HttpError } from '../lib/http-error';
import { mediaStorageDirectory } from './media-storage';

/**
 * Resumable chunked uploads.
 *
 * Bytes are split by the browser into small requests so a single file may be
 * far larger than any proxy body limit, and a dropped connection only loses the
 * chunk that was in flight. Session metadata lives next to the chunks on the
 * durable media volume, so a temporary server restart does not lose progress.
 */

const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
// 4 MB is deliberately below the usual 8 MB proxy/body defaults, so a normal
// upload never reaches a proxy limit in the first place. The client can ask for
// a smaller size and the server accepts as little as 64 KB.
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const MIN_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
/**
 * Refuse pathological chunk counts before creating millions of files. This is
 * a filesystem safety guard, not a media policy: at the 64 KB minimum it still
 * allows a 1 TB file, and at the default 4 MB it allows 64 TB.
 */
const MAX_TOTAL_CHUNKS = 16_000_000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MediaUploadKind = 'IMAGE' | 'VIDEO' | 'AUDIO' | 'FILE';

type UploadMeta = {
  version: 1;
  id: string;
  ownerId: string;
  storageKey: string;
  kind: MediaUploadKind;
  mimeType: string;
  fileName: string | null;
  size: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number;
  assembledChunks: number;
  receivedBytes: number;
  /** Set once the matching ChatMedia row exists, for idempotent completion. */
  mediaId?: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
};

export type MediaUploadSummary = {
  uploadId: string;
  kind: MediaUploadKind;
  mimeType: string;
  fileName: string | null;
  size: number;
  chunkSize: number;
  totalChunks: number;
  receivedBytes: number;
  nextIndex: number;
  complete: boolean;
  expiresAt: string;
};

export type ChunkResult = MediaUploadSummary & {
  duplicate: boolean;
  chunkIndex: number;
};

export type CompletedMediaUpload = {
  storageKey: string;
  size: number;
  kind: MediaUploadKind;
  mimeType: string;
  fileName: string | null;
  mediaId?: string | null;
};

/** Out-of-order chunks are rejected with the index the server needs next. */
export class ChunkConflictError extends Error {
  status = 409;
  nextIndex: number;
  constructor(nextIndex: number) {
    super(`Upload is waiting for chunk ${nextIndex}. Resume from there.`);
    this.nextIndex = nextIndex;
  }
}

const uploadsRoot = () => join(mediaStorageDirectory(), 'uploads');

function assertUploadId(uploadId: string) {
  if (!UUID_PATTERN.test(uploadId)) {
    throw new HttpError(404, 'Upload not found');
  }
  return uploadId;
}

const sessionDirectory = (uploadId: string) =>
  join(uploadsRoot(), assertUploadId(uploadId));

const metaPath = (uploadId: string) => join(sessionDirectory(uploadId), 'meta.json');

const chunksDirectory = (uploadId: string) =>
  join(sessionDirectory(uploadId), 'chunks');

const chunkPath = (uploadId: string, index: number) => {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new HttpError(400, 'Invalid chunk index');
  }
  return join(chunksDirectory(uploadId), `${String(index).padStart(8, '0')}.chunk`);
};

async function fileExists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeMeta(meta: UploadMeta) {
  const directory = sessionDirectory(meta.id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `meta.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(meta), { mode: 0o600 });
  await rename(temporary, metaPath(meta.id));
}

function chunkLength(meta: Pick<UploadMeta, 'chunkSize' | 'size'>, index: number) {
  return Math.min(meta.chunkSize, meta.size - index * meta.chunkSize);
}

function summary(meta: UploadMeta): MediaUploadSummary {
  return {
    uploadId: meta.id,
    kind: meta.kind,
    mimeType: meta.mimeType,
    fileName: meta.fileName,
    size: meta.size,
    chunkSize: meta.chunkSize,
    totalChunks: meta.totalChunks,
    receivedBytes: meta.receivedBytes,
    nextIndex: meta.receivedChunks,
    complete: meta.receivedChunks >= meta.totalChunks,
    expiresAt: meta.expiresAt
  };
}

/**
 * Serialize every mutation of one upload. Chunk requests from the same client
 * may arrive in parallel, and status/complete must never observe a half-written
 * metadata file.
 */
const locks = new Map<string, Promise<void>>();

async function withUploadLock<T>(uploadId: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(uploadId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(uploadId, gate);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (locks.get(uploadId) === gate) locks.delete(uploadId);
  }
}

async function readMeta(uploadId: string): Promise<UploadMeta> {
  let raw: string;
  try {
    raw = await readFile(metaPath(uploadId), 'utf8');
  } catch {
    throw new HttpError(404, 'Upload not found or expired');
  }
  try {
    const parsed = JSON.parse(raw) as UploadMeta;
    if (parsed.version !== 1 || parsed.id !== uploadId) {
      throw new Error('Unsupported upload metadata');
    }
    return parsed;
  } catch {
    throw new HttpError(404, 'Upload not found or expired');
  }
}

async function loadOwnedMeta(uploadId: string, ownerId: string): Promise<UploadMeta> {
  assertUploadId(uploadId);
  const meta = await readMeta(uploadId);
  // Do not reveal whether another account's upload exists.
  if (meta.ownerId !== ownerId) throw new HttpError(404, 'Upload not found');
  if (Date.parse(meta.expiresAt) <= Date.now()) {
    await rm(sessionDirectory(uploadId), { recursive: true, force: true }).catch(() => undefined);
    throw new HttpError(410, 'This upload expired. Please start it again.');
  }
  return meta;
}

export async function createMediaUpload(params: {
  ownerId: string;
  kind: MediaUploadKind;
  mimeType: string;
  fileName: string | null;
  size: number;
  requestedChunkSize?: number;
  maxBytes: number;
  limitMessage: string;
}): Promise<MediaUploadSummary> {
  if (!Number.isSafeInteger(params.size) || params.size <= 0) {
    throw new HttpError(400, 'The selected file is empty or not a valid size');
  }
  // 0 means unlimited: the Host can remove every app-level ceiling.
  if (params.maxBytes > 0 && params.size > params.maxBytes) {
    throw new HttpError(413, params.limitMessage);
  }

  const requested = Number(params.requestedChunkSize);
  const chunkSize = Number.isFinite(requested) && requested > 0
    ? Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.floor(requested)))
    : DEFAULT_CHUNK_BYTES;
  const totalChunks = Math.ceil(params.size / chunkSize);
  if (totalChunks > MAX_TOTAL_CHUNKS) {
    throw new HttpError(413, 'This file has too many chunks. Increase the chunk size.');
  }

  const now = new Date();
  const meta: UploadMeta = {
    version: 1,
    id: randomUUID(),
    ownerId: params.ownerId,
    storageKey: randomUUID(),
    kind: params.kind,
    mimeType: params.mimeType,
    fileName: params.fileName,
    size: params.size,
    chunkSize,
    totalChunks,
    receivedChunks: 0,
    assembledChunks: 0,
    receivedBytes: 0,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + UPLOAD_TTL_MS).toISOString()
  };

  await mkdir(chunksDirectory(meta.id), { recursive: true, mode: 0o700 });
  await writeMeta(meta);
  // Opportunistic cleanup keeps abandoned sessions from filling the disk.
  void cleanupAbandonedUploads().catch((error: unknown) => {
    console.error('Failed to clean up abandoned media uploads', error);
  });
  return summary(meta);
}

export async function getMediaUploadStatus(
  uploadId: string,
  ownerId: string
): Promise<MediaUploadSummary> {
  return withUploadLock(uploadId, async () => summary(await loadOwnedMeta(uploadId, ownerId)));
}

async function readChunkBody(request: IncomingMessage, expected: number): Promise<Buffer> {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > 0 && declared !== expected) {
    request.resume();
    throw new HttpError(400, `Chunk size mismatch. Expected ${expected} bytes.`);
  }

  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > expected) {
      request.resume();
      throw new HttpError(413, `Chunk is larger than ${expected} bytes`);
    }
    parts.push(bytes);
  }
  if (size !== expected) {
    throw new HttpError(400, `Chunk size mismatch. Expected ${expected} bytes, received ${size}.`);
  }
  return Buffer.concat(parts, size);
}

export async function receiveMediaChunk(params: {
  uploadId: string;
  ownerId: string;
  index: number;
  request: IncomingMessage;
}): Promise<ChunkResult> {
  const { uploadId, ownerId, index, request } = params;
  return withUploadLock(uploadId, async () => {
    const meta = await loadOwnedMeta(uploadId, ownerId);
    if (!Number.isSafeInteger(index) || index < 0 || index >= meta.totalChunks) {
      request.resume();
      throw new HttpError(400, 'Chunk index is out of range');
    }

    const expected = chunkLength(meta, index);
    if (index < meta.receivedChunks) {
      // A retried request for an already stored chunk is safe to acknowledge.
      if (await fileExists(chunkPath(uploadId, index))) {
        request.resume();
        return { ...summary(meta), duplicate: true, chunkIndex: index };
      }
      // The file is gone: rewind to this index so the client sends it again.
      meta.receivedChunks = index;
      meta.receivedBytes = Math.min(meta.size, index * meta.chunkSize);
      meta.assembledChunks = Math.min(meta.assembledChunks, index);
      meta.updatedAt = new Date().toISOString();
      await writeMeta(meta);
    }
    if (index > meta.receivedChunks) {
      request.resume();
      throw new ChunkConflictError(meta.receivedChunks);
    }

    const bytes = await readChunkBody(request, expected);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const declaredDigest = String(request.headers['x-chunk-sha256'] || '').toLowerCase();
    if (declaredDigest && declaredDigest !== digest) {
      throw new HttpError(422, 'Chunk checksum mismatch. The chunk will be retried.');
    }

    const temporary = `${chunkPath(uploadId, index)}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, chunkPath(uploadId, index));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }

    meta.receivedChunks = index + 1;
    meta.receivedBytes = Math.min(meta.size, meta.receivedBytes + bytes.length);
    meta.updatedAt = new Date().toISOString();
    meta.expiresAt = new Date(Date.now() + UPLOAD_TTL_MS).toISOString();
    await writeMeta(meta);

    return { ...summary(meta), duplicate: false, chunkIndex: index };
  });
}

async function assembledSize(meta: UploadMeta) {
  return Math.min(meta.size, meta.assembledChunks * meta.chunkSize);
}

/**
 * Joins verified chunks into the final media file. The session is deliberately
 * kept until the caller has created the ChatMedia row, so a database hiccup can
 * be retried without uploading the file again.
 */
export async function completeMediaUpload(
  uploadId: string,
  ownerId: string
): Promise<CompletedMediaUpload> {
  return withUploadLock(uploadId, async () => {
    const meta = await loadOwnedMeta(uploadId, ownerId);
    if (meta.receivedChunks < meta.totalChunks) {
      throw new ChunkConflictError(meta.receivedChunks);
    }

    const finalPath = join(mediaStorageDirectory(), meta.storageKey);
    const assemblingPath = `${finalPath}.assembling`;
    const existingFinal = await fileExists(finalPath);
    if (existingFinal) {
      const info = await stat(finalPath);
      if (info.size === meta.size) {
        return {
          storageKey: meta.storageKey,
          size: meta.size,
          kind: meta.kind,
          mimeType: meta.mimeType,
          fileName: meta.fileName,
          mediaId: meta.mediaId ?? null
        };
      }
      await rm(finalPath, { force: true });
      throw new HttpError(409, 'The assembled file was incomplete. Please upload it again.');
    }

    const assemblingExists = await fileExists(assemblingPath);
    if (assemblingExists) {
      const info = await stat(assemblingPath);
      const expected = await assembledSize(meta);
      if (info.size !== expected) {
        // The client cannot resume this safely because earlier chunks are gone.
        await rm(assemblingPath, { force: true });
        await rm(sessionDirectory(uploadId), { recursive: true, force: true });
        throw new HttpError(409, 'The upload could not be resumed. Please upload it again.');
      }
    } else if (meta.assembledChunks > 0) {
      await rm(sessionDirectory(uploadId), { recursive: true, force: true });
      throw new HttpError(409, 'The upload could not be resumed. Please upload it again.');
    }

    await mkdir(mediaStorageDirectory(), { recursive: true, mode: 0o700 });
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(assemblingPath, 'a', 0o600);
      for (let index = meta.assembledChunks; index < meta.totalChunks; index += 1) {
        const sourcePath = chunkPath(uploadId, index);
        let bytes: Buffer;
        try {
          bytes = await readFile(sourcePath);
        } catch {
          throw new ChunkConflictError(index);
        }
        const expected = chunkLength(meta, index);
        if (bytes.length !== expected) {
          throw new ChunkConflictError(index);
        }
        await handle.write(bytes);
        await handle.datasync();
        meta.assembledChunks = index + 1;
        meta.receivedChunks = Math.max(meta.receivedChunks, meta.assembledChunks);
        meta.updatedAt = new Date().toISOString();
        await writeMeta(meta);
        await rm(sourcePath, { force: true });
      }
      await handle.close();
      handle = null;

      const info = await stat(assemblingPath);
      if (info.size !== meta.size) {
        throw new HttpError(409, 'The uploaded file is incomplete. Please upload it again.');
      }
      await rename(assemblingPath, finalPath);
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      throw error;
    }

    return {
      storageKey: meta.storageKey,
      size: meta.size,
      kind: meta.kind,
      mimeType: meta.mimeType,
      fileName: meta.fileName,
      mediaId: meta.mediaId ?? null
    };
  });
}

/**
 * Records the ChatMedia row and drops the now-unneeded chunk files. The tiny
 * metadata session is kept until its TTL so a duplicate `complete` request can
 * return the same media row instead of creating a second one.
 */
export async function finishMediaUpload(
  uploadId: string,
  ownerId: string,
  mediaId: string
) {
  await withUploadLock(uploadId, async () => {
    const meta = await loadOwnedMeta(uploadId, ownerId).catch(() => null);
    if (!meta) return;
    meta.mediaId = mediaId;
    meta.updatedAt = new Date().toISOString();
    meta.expiresAt = new Date(Date.now() + UPLOAD_TTL_MS).toISOString();
    await writeMeta(meta);
    await rm(chunksDirectory(uploadId), { recursive: true, force: true }).catch(() => undefined);
  });
}

/** Explicit cancel/remove: also deletes a not-yet-referenced final file. */
export async function cancelMediaUpload(uploadId: string, ownerId: string) {
  await withUploadLock(uploadId, async () => {
    const meta = await readMeta(uploadId).catch(() => null);
    if (!meta || meta.ownerId !== ownerId) return;
    // Never delete a finalized file that a message already references.
    if (!meta.mediaId) {
      await rm(join(mediaStorageDirectory(), meta.storageKey), { force: true }).catch(
        () => undefined
      );
      await rm(`${join(mediaStorageDirectory(), meta.storageKey)}.assembling`, {
        force: true
      }).catch(() => undefined);
    }
    await rm(sessionDirectory(uploadId), { recursive: true, force: true });
  });
}

/**
 * Startup/periodic maintenance: removes expired sessions and orphaned assembly
 * and legacy `.part` files. Final files referenced by ChatMedia are untouched.
 */
export async function cleanupAbandonedUploads() {
  const root = uploadsRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const entries = await readdir(root, { withFileTypes: true });
  const now = Date.now();

  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && UUID_PATTERN.test(entry.name))
      .map(async (entry) => {
        const directory = join(root, entry.name);
        let expiresAt = 0;
        try {
          const meta = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8')) as UploadMeta;
          expiresAt = Date.parse(meta.expiresAt);
        } catch {
          // A session without readable metadata is abandoned.
        }
        if (!expiresAt || Number.isNaN(expiresAt)) {
          const info = await stat(directory).catch(() => null);
          expiresAt = info ? info.mtimeMs + UPLOAD_TTL_MS : 0;
        }
        if (expiresAt && expiresAt <= now) {
          await rm(directory, { recursive: true, force: true }).catch(() => undefined);
        }
      })
  );

  const storage = await readdir(mediaStorageDirectory(), { withFileTypes: true }).catch(
    () => []
  );
  await Promise.all(
    storage
      .filter(
        (entry) =>
          entry.isFile() &&
          (entry.name.endsWith('.assembling') || entry.name.endsWith('.part'))
      )
      .map(async (entry) => {
        const path = join(mediaStorageDirectory(), entry.name);
        const info = await stat(path).catch(() => null);
        if (info && info.mtimeMs + UPLOAD_TTL_MS <= now) {
          await rm(path, { force: true }).catch(() => undefined);
        }
      })
  );
}
