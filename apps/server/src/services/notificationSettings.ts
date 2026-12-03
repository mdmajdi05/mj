import { prisma } from '../lib/prisma';

/** The singleton row id used by the global notification feature switch. */
export const NOTIFICATION_SETTING_ID = 'global';

export type NotificationFeatureState = {
  enabled: boolean;
  pushConfigured: boolean;
  /** Number of registered browser/device push subscriptions. */
  pushSubscriptions: number;
  updatedAt: Date | null;
  /** Admin-configurable push notification copy per event type. */
  notificationTexts?: Record<string, string> | null;
  /** Admin-configurable incoming call button labels. */
  callAcceptText?: string | null;
  callRejectText?: string | null;
};

/** The default copy used when no admin override is saved. */
export const DEFAULT_NOTIFICATION_TEXT = 'New activity';
export const DEFAULT_NOTIFICATION_TITLE = 'Study with Game';
export const NOTIFICATION_TEXT_MAX = 160;
export const NOTIFICATION_TITLE_MAX = 80;
export const CALL_LABEL_MAX = 24;

export const DEFAULT_NOTIFICATION_TEXTS: Record<string, string> = {
  NOTIFICATION_TITLE: DEFAULT_NOTIFICATION_TITLE,
  NEW_MESSAGE: DEFAULT_NOTIFICATION_TEXT,
  GAME_MESSAGE: DEFAULT_NOTIFICATION_TEXT,
  CALL_INCOMING: DEFAULT_NOTIFICATION_TEXT,
  PERMISSION_REQUEST: 'New permission request',
  ACTIVITY: DEFAULT_NOTIFICATION_TEXT
};

export const NOTIFICATION_TEXT_KEYS = Object.keys(DEFAULT_NOTIFICATION_TEXTS);

function cleanText(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLength);
}

/** Returns the admin-configured copy for every notification event type. */
export async function getNotificationTexts(): Promise<Record<string, string>> {
  const row = await prisma.notificationSetting
    .findUnique({ where: { id: NOTIFICATION_SETTING_ID } })
    .catch(() => null);
  const saved = (row?.notificationTexts ?? null) as Record<string, unknown> | null;
  const result: Record<string, string> = { ...DEFAULT_NOTIFICATION_TEXTS };
  for (const [key, value] of Object.entries(saved ?? {})) {
    // Ignore unknown keys so stale data cannot leak arbitrary copy.
    if (!(key in DEFAULT_NOTIFICATION_TEXTS)) continue;
    const fallback = DEFAULT_NOTIFICATION_TEXTS[key];
    const max = key === 'NOTIFICATION_TITLE' ? NOTIFICATION_TITLE_MAX : NOTIFICATION_TEXT_MAX;
    result[key] = cleanText(value, fallback, max);
  }
  return result;
}

/** Picks the body copy for one event type from an already-loaded copy map. */
export function notificationBodyFor(
  eventType: string | null | undefined,
  texts: Record<string, string>
) {
  const key =
    eventType && eventType in DEFAULT_NOTIFICATION_TEXTS && eventType !== 'NOTIFICATION_TITLE'
      ? eventType
      : 'ACTIVITY';
  return texts[key] || DEFAULT_NOTIFICATION_TEXT;
}

/** Resolves the title/body used by both in-page and background notifications. */
export async function getNotificationCopy(eventType?: string) {
  const texts = await getNotificationTexts();
  return {
    title: texts.NOTIFICATION_TITLE || DEFAULT_NOTIFICATION_TITLE,
    body: notificationBodyFor(eventType, texts)
  };
}

/** The default incoming call button labels. */
export const DEFAULT_CALL_ACCEPT_TEXT = 'Pay';
export const DEFAULT_CALL_REJECT_TEXT = 'Reject';

/** True when the server has Web Push (VAPID) credentials configured. */
export function isPushConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

/** The Host's global switch is authoritative: when off nothing is emitted. */
export async function isGlobalNotificationsEnabled(): Promise<boolean> {
  const row = await prisma.notificationSetting
    .findUnique({ where: { id: NOTIFICATION_SETTING_ID } })
    .catch(() => null);
  return row?.enabled ?? true;
}

export async function getNotificationFeatureState(): Promise<NotificationFeatureState> {
  const [row, pushSubscriptions] = await Promise.all([
    prisma.notificationSetting
      .findUnique({ where: { id: NOTIFICATION_SETTING_ID } })
      .catch(() => null),
    prisma.pushSubscription.count().catch(() => 0)
  ]);
  return {
    enabled: row?.enabled ?? true,
    pushConfigured: isPushConfigured(),
    pushSubscriptions,
    updatedAt: row?.updatedAt ?? null,
    notificationTexts: await getNotificationTexts(),
    callAcceptText: cleanText(
      row?.callAcceptText,
      DEFAULT_CALL_ACCEPT_TEXT,
      CALL_LABEL_MAX
    ),
    callRejectText: cleanText(
      row?.callRejectText,
      DEFAULT_CALL_REJECT_TEXT,
      CALL_LABEL_MAX
    )
  };
}

export async function setGlobalNotificationsEnabled(enabled: boolean, updatedBy: string) {
  const row = await prisma.notificationSetting.upsert({
    where: { id: NOTIFICATION_SETTING_ID },
    create: { id: NOTIFICATION_SETTING_ID, enabled, updatedBy },
    update: { enabled, updatedBy }
  });
  return {
    enabled: row.enabled,
    pushConfigured: isPushConfigured(),
    updatedAt: row.updatedAt
  };
}

/**
 * Admin-configurable notification copy. Only the Host should call this; the
 * values persist on the global notification setting and are used for every
 * push notification until changed again.
 */
export async function setNotificationCopies(params: {
  notificationTexts?: Record<string, string>;
  callAcceptText?: string;
  callRejectText?: string;
  updatedBy: string;
}) {
  const existing = await prisma.notificationSetting
    .findUnique({
      where: { id: NOTIFICATION_SETTING_ID },
      select: { notificationTexts: true }
    })
    .catch(() => null);
  const current = (existing?.notificationTexts ?? null) as Record<string, unknown> | null;

  // Merge partial updates so saving one field never erases another.
  const nextTexts: Record<string, string> = { ...DEFAULT_NOTIFICATION_TEXTS };
  for (const key of NOTIFICATION_TEXT_KEYS) {
    const fromRequest = params.notificationTexts?.[key];
    const fromDatabase = current?.[key];
    const fallback = DEFAULT_NOTIFICATION_TEXTS[key];
    const max = key === 'NOTIFICATION_TITLE' ? NOTIFICATION_TITLE_MAX : NOTIFICATION_TEXT_MAX;
    nextTexts[key] = cleanText(
      fromRequest !== undefined ? fromRequest : fromDatabase,
      fallback,
      max
    );
  }

  const row = await prisma.notificationSetting.upsert({
    where: { id: NOTIFICATION_SETTING_ID },
    create: {
      id: NOTIFICATION_SETTING_ID,
      enabled: true,
      updatedBy: params.updatedBy,
      notificationTexts: nextTexts,
      callAcceptText:
        params.callAcceptText === undefined
          ? DEFAULT_CALL_ACCEPT_TEXT
          : cleanText(params.callAcceptText, DEFAULT_CALL_ACCEPT_TEXT, CALL_LABEL_MAX),
      callRejectText:
        params.callRejectText === undefined
          ? DEFAULT_CALL_REJECT_TEXT
          : cleanText(params.callRejectText, DEFAULT_CALL_REJECT_TEXT, CALL_LABEL_MAX)
    },
    update: {
      notificationTexts: nextTexts,
      ...(params.callAcceptText !== undefined
        ? {
            callAcceptText: cleanText(
              params.callAcceptText,
              DEFAULT_CALL_ACCEPT_TEXT,
              CALL_LABEL_MAX
            )
          }
        : {}),
      ...(params.callRejectText !== undefined
        ? {
            callRejectText: cleanText(
              params.callRejectText,
              DEFAULT_CALL_REJECT_TEXT,
              CALL_LABEL_MAX
            )
          }
        : {})
    }
  });
  const texts = await getNotificationTexts();
  return {
    enabled: row.enabled,
    pushConfigured: isPushConfigured(),
    updatedAt: row.updatedAt,
    notificationTexts: texts,
    callAcceptText: row.callAcceptText ?? DEFAULT_CALL_ACCEPT_TEXT,
    callRejectText: row.callRejectText ?? DEFAULT_CALL_REJECT_TEXT
  };
}
