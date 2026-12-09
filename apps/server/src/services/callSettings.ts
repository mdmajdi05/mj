import { prisma } from '../lib/prisma';

export const CALL_SETTING_ID = 'global';

export type GuestMuteHostPolicy = 'ON_LEAVE_CHAT' | 'ON_LEAVE_CHROME' | 'NEVER';

export type CallSettingState = {
  hostAlwaysHearsGuest: boolean;
  guestMuteHostPolicy: GuestMuteHostPolicy;
  updatedAt: Date | null;
  updatedBy: string | null;
};

export const DEFAULT_HOST_ALWAYS_HEARS_GUEST = true;
export const DEFAULT_GUEST_MUTE_HOST_POLICY: GuestMuteHostPolicy = 'ON_LEAVE_CHAT';

export function normalizeGuestMuteHostPolicy(value: unknown): GuestMuteHostPolicy {
  if (value === 'ON_LEAVE_CHAT' || value === 'ON_LEAVE_CHROME' || value === 'NEVER') {
    return value;
  }
  return DEFAULT_GUEST_MUTE_HOST_POLICY;
}

/** Returns the Host-managed advanced calling behavior shared by all participants. */
export async function getCallSettings(): Promise<CallSettingState> {
  const row = await prisma.callSetting
    .findUnique({ where: { id: CALL_SETTING_ID } })
    .catch(() => null);
  return {
    hostAlwaysHearsGuest: row?.hostAlwaysHearsGuest ?? DEFAULT_HOST_ALWAYS_HEARS_GUEST,
    guestMuteHostPolicy: normalizeGuestMuteHostPolicy(row?.guestMuteHostPolicy),
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null
  };
}

/** Persists Host-managed calling options so changes survive restarts and apply live. */
export async function updateCallSettings(params: {
  hostAlwaysHearsGuest?: boolean;
  guestMuteHostPolicy?: GuestMuteHostPolicy;
  updatedBy: string;
}): Promise<CallSettingState> {
  const existing = await getCallSettings();
  const hostAlwaysHearsGuest =
    params.hostAlwaysHearsGuest !== undefined
      ? Boolean(params.hostAlwaysHearsGuest)
      : existing.hostAlwaysHearsGuest;
  const guestMuteHostPolicy =
    params.guestMuteHostPolicy !== undefined
      ? normalizeGuestMuteHostPolicy(params.guestMuteHostPolicy)
      : existing.guestMuteHostPolicy;

  const row = await prisma.callSetting.upsert({
    where: { id: CALL_SETTING_ID },
    create: {
      id: CALL_SETTING_ID,
      hostAlwaysHearsGuest,
      guestMuteHostPolicy,
      updatedBy: params.updatedBy
    },
    update: {
      hostAlwaysHearsGuest,
      guestMuteHostPolicy,
      updatedBy: params.updatedBy
    }
  });

  return {
    hostAlwaysHearsGuest: row.hostAlwaysHearsGuest,
    guestMuteHostPolicy: normalizeGuestMuteHostPolicy(row.guestMuteHostPolicy),
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy
  };
}
