import { API } from './api';

/**
 * Resumable chunked media upload.
 *
 * The browser sends small chunks because a single huge request is the first
 * thing every proxy, browser and mobile network rejects. Session progress is
 * remembered in sessionStorage, so a failed request (or even a refresh) resumes
 * from the server-confirmed next chunk instead of starting the file again.
 */

export type UploadedMedia = {
  id: string;
  kind: string;
  mimeType: string;
  fileName: string | null;
  size: number;
};

export type UploadSnapshot = {
  uploadId: string;
  uploadedBytes: number;
  totalBytes: number;
  nextIndex: number;
  totalChunks: number;
};

type UploadSession = {
  uploadId: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  receivedBytes: number;
  nextIndex: number;
};

type UploadStatus = UploadSession & {
  kind: string;
  mimeType: string;
  fileName: string | null;
  complete: boolean;
};

const STORAGE_PREFIX = 'duo.media.upload.';
const MAX_ATTEMPTS = 6;
// Start below common 8 MB proxy limits. If a proxy still rejects a chunk, the
// upload restarts with half the size, down to 64 KB, instead of failing.
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const MIN_CHUNK_BYTES = 64 * 1024;
const MAX_ADAPTIVE_RESTARTS = 4;
const CHUNK_TIMEOUT_MS = 2 * 60 * 1000;
const memorySessions = new Map<string, UploadSession>();

export class ResumableUploadError extends Error {
  status: number;
  uploadId?: string;
  uploadedBytes?: number;
  constructor(message: string, status = 0, session?: UploadSession) {
    super(message);
    this.name = 'ResumableUploadError';
    this.status = status;
    this.uploadId = session?.uploadId;
    this.uploadedBytes = session?.receivedBytes;
  }
}

function fingerprint(file: File) {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

const storageKey = (file: File) => `${STORAGE_PREFIX}${fingerprint(file)}`;

function isAbortError(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/** Only a definitively gone session should be discarded and restarted. */
function isMissingSession(error: unknown) {
  return (
    error instanceof ResumableUploadError &&
    (error.status === 404 || error.status === 410)
  );
}

/** A proxy/body-size rejection is retried with smaller chunks. */
function isPayloadTooLarge(error: unknown) {
  return error instanceof ResumableUploadError && error.status === 413;
}

function readSession(file: File): UploadSession | null {
  const key = storageKey(file);
  const cached = memorySessions.get(key);
  if (cached) return cached;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UploadSession;
    if (
      !parsed?.uploadId ||
      parsed.size !== file.size ||
      !Number.isFinite(parsed.chunkSize) ||
      !Number.isFinite(parsed.totalChunks)
    ) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    memorySessions.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function saveSession(file: File, session: UploadSession) {
  memorySessions.set(storageKey(file), session);
  try {
    window.sessionStorage.setItem(storageKey(file), JSON.stringify(session));
  } catch {
    // Private browsing may disable storage; the in-memory map still works.
  }
}

function clearSession(file: File) {
  memorySessions.delete(storageKey(file));
  try {
    window.sessionStorage.removeItem(storageKey(file));
  } catch {
    // Ignore storage failures.
  }
}

function delay(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}

async function parseJson(response: Response): Promise<any> {
  return response.json().catch(() => ({}));
}

function sessionFromStatus(status: UploadStatus): UploadSession {
  return {
    uploadId: status.uploadId,
    size: status.size,
    chunkSize: status.chunkSize,
    totalChunks: status.totalChunks,
    receivedBytes: status.receivedBytes,
    nextIndex: status.nextIndex
  };
}

async function initiateUpload(
  file: File,
  chunkSize = DEFAULT_CHUNK_BYTES
): Promise<UploadSession> {
  const response = await fetch(`${API}/api/chat/media/uploads`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name || 'attachment',
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      chunkSize
    })
  });
  const data = await parseJson(response);
  if (!response.ok) {
    throw new ResumableUploadError(
      data?.error || `Could not start the upload (${response.status})`,
      response.status
    );
  }
  if (!data?.uploadId || !Number.isFinite(data.chunkSize)) {
    throw new ResumableUploadError('The server did not return a valid upload session');
  }
  return {
    uploadId: data.uploadId,
    size: Number(data.size) || file.size,
    chunkSize: Number(data.chunkSize),
    totalChunks: Number(data.totalChunks),
    receivedBytes: Number(data.receivedBytes) || 0,
    nextIndex: Number(data.nextIndex) || 0
  };
}

async function fetchStatus(uploadId: string): Promise<UploadStatus> {
  const response = await fetch(`${API}/api/chat/media/uploads/${uploadId}`, {
    credentials: 'include'
  });
  const data = await parseJson(response);
  if (!response.ok) {
    throw new ResumableUploadError(
      data?.error || `Upload status is unavailable (${response.status})`,
      response.status
    );
  }
  return data as UploadStatus;
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return '';
  }
}

type ChunkResponse =
  | { conflict: true; nextIndex: number; receivedBytes: number }
  | { conflict: false; nextIndex: number; receivedBytes: number; duplicate: boolean };

function sendChunk(params: {
  uploadId: string;
  index: number;
  blob: Blob;
  hash: string;
  signal?: AbortSignal;
  onLoaded: (loaded: number) => void;
}): Promise<ChunkResponse> {
  const { uploadId, index, blob, hash, signal, onLoaded } = params;
  return new Promise<ChunkResponse>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload cancelled.', 'AbortError'));
      return;
    }
    const request = new XMLHttpRequest();
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      try {
        request.abort();
      } catch {
        // The request may already be finished.
      }
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (value: ChunkResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    signal?.addEventListener('abort', abort, { once: true });
    request.open(
      'PUT',
      `${API}/api/chat/media/uploads/${uploadId}/chunks/${index}`
    );
    // A stalled mobile connection must fail and resume, not hang forever.
    request.timeout = CHUNK_TIMEOUT_MS;
    request.withCredentials = true;
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    if (hash) request.setRequestHeader('X-Chunk-Sha256', hash);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onLoaded(event.loaded);
    };
    request.onload = () => {
      let data: any = {};
      try {
        data = JSON.parse(request.responseText || '{}');
      } catch {
        data = {};
      }
      if (
        request.status === 409 &&
        Number.isFinite(Number(data?.nextIndex))
      ) {
        succeed({
          conflict: true,
          nextIndex: Number(data.nextIndex),
          receivedBytes: Number(data.receivedBytes) || 0
        });
        return;
      }
      if (request.status < 200 || request.status >= 300) {
        fail(
          new ResumableUploadError(
            data?.error || `Chunk upload failed (${request.status})`,
            request.status
          )
        );
        return;
      }
      succeed({
        conflict: false,
        nextIndex: Number(data?.nextIndex) || index + 1,
        receivedBytes: Number(data?.receivedBytes) || 0,
        duplicate: Boolean(data?.duplicate)
      });
    };
    request.onerror = () =>
      fail(new ResumableUploadError('Network error while uploading a chunk', 0));
    request.onabort = () => fail(new DOMException('Upload cancelled.', 'AbortError'));
    request.ontimeout = () =>
      fail(new ResumableUploadError('The upload timed out. Tap retry.', 0));
    request.send(blob);
  });
}

type CompleteResponse =
  | { conflict: true; nextIndex: number; receivedBytes: number }
  | { conflict: false; media: UploadedMedia };

async function completeUpload(uploadId: string): Promise<CompleteResponse> {
  const response = await fetch(
    `${API}/api/chat/media/uploads/${uploadId}/complete`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }
  );
  const data = await parseJson(response);
  if (response.status === 409 && Number.isFinite(Number(data?.nextIndex))) {
    return {
      conflict: true,
      nextIndex: Number(data.nextIndex),
      receivedBytes: Number(data.receivedBytes) || 0
    };
  }
  if (!response.ok) {
    throw new ResumableUploadError(
      data?.error || `Could not finish the upload (${response.status})`,
      response.status
    );
  }
  return { conflict: false, media: data as UploadedMedia };
}

/**
 * Uploads any file and returns the finalized ChatMedia metadata. Safe to call
 * again after a failure: the same file fingerprint resumes the same session.
 */
export async function uploadMediaResumable(
  file: File,
  options: {
    /** Continue this exact server session when retrying a failed upload. */
    uploadId?: string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
    onSnapshot?: (snapshot: UploadSnapshot) => void;
  } = {}
): Promise<UploadedMedia> {
  const { uploadId, signal, onProgress, onSnapshot } = options;
  if (!file.size) throw new Error('Choose a file or a photo to send');

  let chunkSize = DEFAULT_CHUNK_BYTES;
  let adaptiveRestarts = 0;
  let session: UploadSession | null = null;
  if (uploadId) {
    try {
      const status = await fetchStatus(uploadId);
      if (status.size === file.size) {
        session = sessionFromStatus(status);
        saveSession(file, session);
      }
    } catch (error) {
      // A temporary network failure must not throw away a valid session.
      // Missing/expired sessions simply fall through to a fresh start.
      if (!isMissingSession(error)) {
        const stored = readSession(file);
        if (stored?.uploadId === uploadId) session = stored;
      }
    }
  }
  if (!session) {
    const stored = readSession(file);
    if (stored) {
      try {
        const status = await fetchStatus(stored.uploadId);
        if (status.size !== file.size) {
          clearSession(file);
        } else {
          session = sessionFromStatus(status);
          saveSession(file, session);
        }
      } catch (error) {
        if (isMissingSession(error)) {
          clearSession(file);
        } else {
          // Keep the known session; the chunk loop will retry instead of
          // re-uploading the entire file from zero.
          session = stored;
        }
      }
    }
  }
  if (!session) {
    session = await initiateUpload(file, chunkSize);
    saveSession(file, session);
  }

  const publish = () => {
    onSnapshot?.({
      uploadId: session!.uploadId,
      uploadedBytes: session!.receivedBytes,
      totalBytes: file.size,
      nextIndex: session!.nextIndex,
      totalChunks: session!.totalChunks
    });
  };
  let currentChunkLoaded = 0;
  const reportProgress = (extra = 0) => {
    if (!onProgress) return;
    const uploaded = Math.min(
      file.size,
      session!.receivedBytes + currentChunkLoaded + extra
    );
    onProgress(Math.min(99, Math.round((uploaded / file.size) * 100)));
  };

  publish();
  reportProgress();

  while (true) {
    while (session.nextIndex < session.totalChunks) {
      if (signal?.aborted) throw new DOMException('Upload cancelled.', 'AbortError');
      const index = session.nextIndex;
      const start = index * session.chunkSize;
      const end = Math.min(file.size, start + session.chunkSize);
      const blob = file.slice(start, end);
      const hash = await sha256Hex(await blob.arrayBuffer());
      let attempts = 0;
      let advanced = false;

      while (!advanced) {
        if (signal?.aborted) throw new DOMException('Upload cancelled.', 'AbortError');
        currentChunkLoaded = 0;
        try {
          const result = await sendChunk({
            uploadId: session.uploadId,
            index,
            blob,
            hash,
            signal,
            onLoaded: (loaded) => {
              currentChunkLoaded = loaded;
              reportProgress();
            }
          });
          if (result.conflict) {
            session.nextIndex = result.nextIndex;
            session.receivedBytes = Math.max(
              session.receivedBytes,
              result.receivedBytes
            );
          } else {
            session.nextIndex = result.nextIndex;
            session.receivedBytes = Math.max(
              session.receivedBytes,
              result.receivedBytes,
              Math.min(file.size, result.nextIndex * session.chunkSize)
            );
          }
          currentChunkLoaded = 0;
          saveSession(file, session);
          publish();
          reportProgress();
          advanced = true;
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) {
            throw new DOMException('Upload cancelled.', 'AbortError');
          }
          if (
            isPayloadTooLarge(error) &&
            // Only restart while nothing has been accepted yet, so a resume is
            // never thrown away. A later 413 is retried on the same session.
            session.receivedBytes === 0 &&
            adaptiveRestarts < MAX_ADAPTIVE_RESTARTS &&
            chunkSize > MIN_CHUNK_BYTES
          ) {
            adaptiveRestarts += 1;
            const nextChunkSize = Math.max(
              MIN_CHUNK_BYTES,
              Math.floor(chunkSize / 2)
            );
            // The proxy rejected this body size. Chunk offsets change with the
            // size, so drop the empty session and start again smaller.
            await cancelChunkedUpload(session.uploadId, file);
            chunkSize = nextChunkSize;
            session = await initiateUpload(file, chunkSize);
            saveSession(file, session);
            currentChunkLoaded = 0;
            publish();
            reportProgress();
            break;
          }
          attempts += 1;
          // The chunk may have reached the server before the socket broke.
          // Ask for the authoritative resume point before sending it again.
          try {
            const status = await fetchStatus(session.uploadId);
            if (status.nextIndex > session.nextIndex) {
              session = sessionFromStatus(status);
              saveSession(file, session);
              publish();
              reportProgress();
              advanced = true;
              break;
            }
          } catch {
            // Status itself may fail while offline; keep retrying the chunk.
          }
          if (attempts >= MAX_ATTEMPTS) {
            saveSession(file, session);
            throw new ResumableUploadError(
              error instanceof Error
                ? error.message
                : 'Upload failed. Tap retry to resume from the last chunk.',
              0,
              session
            );
          }
          await delay(
            Math.min(8000, 500 * 2 ** (attempts - 1)) +
              Math.floor(Math.random() * 250)
          );
        }
      }
    }

    const completed = await completeUpload(session.uploadId);
    if (completed.conflict) {
      session.nextIndex = completed.nextIndex;
      session.receivedBytes = Math.max(
        session.receivedBytes,
        completed.receivedBytes
      );
      saveSession(file, session);
      publish();
      reportProgress();
      continue;
    }

    clearSession(file);
    onProgress?.(100);
    return completed.media;
  }
}

/** Explicit cancel: removes the server session and any partial bytes. */
export async function cancelChunkedUpload(
  uploadIdOrFile: string | File,
  maybeFile?: File
): Promise<void> {
  const uploadId =
    typeof uploadIdOrFile === 'string' ? uploadIdOrFile : readSession(uploadIdOrFile)?.uploadId;
  const file = typeof uploadIdOrFile === 'string' ? maybeFile : uploadIdOrFile;
  if (file) clearSession(file);
  if (!uploadId) return;
  try {
    await fetch(`${API}/api/chat/media/uploads/${uploadId}`, {
      method: 'DELETE',
      credentials: 'include'
    });
  } catch {
    // The server will remove abandoned sessions by TTL.
  }
}
