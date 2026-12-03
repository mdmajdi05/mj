import { prisma } from '../lib/prisma';

/** The singleton row id used by the global media upload setting. */
export const MEDIA_SETTING_ID = 'global';

/**
 * Initial value used only to create the singleton row. Once the row exists,
 * the value saved by the Host is authoritative. 0 means "Unlimited": the app
 * imposes no ceiling and the only bound is the device's free disk space.
 */
export const DEFAULT_MAX_UPLOAD_MB = 0;

/**
 * PostgreSQL stores maxUploadMb as a 32-bit INTEGER. This is a storage guard,
 * not a media policy: it allows roughly two petabytes, far above any real
 * upload, while keeping the column valid.
 */
export const MAX_UPLOAD_MB_VALUE = 2_147_483_647;

export type MediaSettingState = {
  /** 0 means unlimited. */
  maxUploadMb: number;
  /** 0 means unlimited. */
  maxUploadBytes: number;
  unlimited: boolean;
  updatedAt: Date | null;
  updatedBy: string | null;
};

function normalizeMaxUploadMb(value: number | null | undefined): number {
  if (value === 0) return 0;
  if (!Number.isFinite(value) || !value || value < 0) return DEFAULT_MAX_UPLOAD_MB;
  return Math.min(MAX_UPLOAD_MB_VALUE, Math.floor(value));
}

function stateFromRow(row: {
  maxUploadMb: number;
  updatedAt: Date | null;
  updatedBy: string | null;
}): MediaSettingState {
  // Older deployments created the singleton with 2048 MB and never recorded
  // an editor. Treat that untouched legacy default as Unlimited even if the
  // migration has not run yet; an explicit Host value still wins.
  const legacyUntouchedDefault = row.maxUploadMb === 2048 && !row.updatedBy;
  const maxUploadMb = legacyUntouchedDefault ? 0 : normalizeMaxUploadMb(row.maxUploadMb);
  return {
    maxUploadMb,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    unlimited: maxUploadMb === 0,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy
  };
}

/** Returns the Host-managed ceiling shared by every media kind. */
export async function getMediaSetting(): Promise<MediaSettingState> {
  const row = await prisma.mediaSetting
    .findUnique({ where: { id: MEDIA_SETTING_ID } })
    .catch(() => null);
  if (!row) {
    return {
      maxUploadMb: DEFAULT_MAX_UPLOAD_MB,
      maxUploadBytes: DEFAULT_MAX_UPLOAD_MB * 1024 * 1024,
      unlimited: DEFAULT_MAX_UPLOAD_MB === 0,
      updatedAt: null,
      updatedBy: null
    };
  }
  return stateFromRow(row);
}

/**
 * Persists the Host's chosen ceiling. The caller is responsible for the
 * host-only check; every client receives the new value through the socket
 * `media:upload-limit` event.
 */
export async function setMediaUploadLimit(
  maxUploadMb: number,
  updatedBy: string
): Promise<MediaSettingState> {
  const normalized = normalizeMaxUploadMb(maxUploadMb);
  const row = await prisma.mediaSetting.upsert({
    where: { id: MEDIA_SETTING_ID },
    create: {
      id: MEDIA_SETTING_ID,
      maxUploadMb: normalized,
      updatedBy
    },
    update: {
      maxUploadMb: normalized,
      updatedBy
    }
  });
  return stateFromRow(row);
}
