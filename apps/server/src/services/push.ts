import webpush from 'web-push';
import { prisma } from '../middleware/auth';
import {
  isGlobalNotificationsEnabled,
  getNotificationCopy
} from './notificationSettings';

const pub = process.env.VAPID_PUBLIC_KEY || '';
const priv = process.env.VAPID_PRIVATE_KEY || '';

if (pub && priv) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    pub,
    priv
  );
}

export type PushDeliveryResult = {
  /** VAPID credentials exist on the server. */
  configured: boolean;
  /** The Host's master switch is on. */
  globalEnabled: boolean;
  /** The account may receive chat/push notifications. */
  allowed: boolean;
  /** The account enabled browser notifications in Settings. */
  browserEnabled: boolean;
  /** Stored devices/subscriptions for this account. */
  subscriptions: number;
  sent: number;
  failed: number;
  /** Expired subscriptions removed after a 404/410 from the push service. */
  removed: number;
  reason?: string;
};

/**
 * Background Web Push for one account.
 *
 * Delivery requires all of the following:
 *  1. VAPID credentials are configured on the server.
 *  2. The Host's global notification switch is on.
 *  3. The Host has not revoked notifications for this account.
 *  4. The account enabled browser notifications in Settings and registered a
 *     push subscription.
 *
 * The payload intentionally contains no message text, sender name or
 * attachment name. The title/body come from the Host's notification copy.
 *
 * The returned diagnostics let the Admin panel explain why a test notification
 * did or did not reach a device, instead of silently doing nothing.
 */
export async function sendGenericPush(
  userId: string,
  eventType?: string,
  copy?: { title: string; body: string }
): Promise<PushDeliveryResult> {
  const result: PushDeliveryResult = {
    configured: Boolean(pub && priv),
    globalEnabled: true,
    allowed: true,
    browserEnabled: false,
    subscriptions: 0,
    sent: 0,
    failed: 0,
    removed: 0
  };

  if (!pub || !priv) {
    result.reason = 'push-not-configured';
    return result;
  }

  const [globalEnabled, access, preference] = await Promise.all([
    isGlobalNotificationsEnabled(),
    prisma.userPreference.findUnique({
      where: { userId },
      select: {
        chatNotifications: true,
        adminPushNotifications: true,
        adminButterflyNotifications: true,
        adminSoundNotifications: true
      }
    }),
    prisma.notificationPreference.findUnique({ where: { userId } })
  ]);

  // Admin-wide switch wins over everything else.
  if (!globalEnabled) {
    result.globalEnabled = false;
    result.reason = 'notifications-disabled';
    return result;
  }
  // Host grant must allow notifications; butterfly, sound and Chrome push each
  // have their own user-controlled switch.
  if (access?.chatNotifications === false) {
    result.allowed = false;
    result.reason = 'chat-notifications-disabled';
    return result;
  }
  if (access?.adminPushNotifications === false) {
    result.allowed = false;
    result.reason = 'push-disabled-for-account';
    return result;
  }
  if (!preference?.browser) {
    result.reason = 'browser-notifications-off';
    return result;
  }
  result.browserEnabled = true;

  const subscriptions = await prisma.pushSubscription.findMany({ where: { userId } });
  result.subscriptions = subscriptions.length;
  if (!subscriptions.length) {
    result.reason = 'no-subscriptions';
    return result;
  }

  const resolved = copy ?? (await getNotificationCopy(eventType));
  const payload = JSON.stringify({
    title: resolved.title,
    body: resolved.body,
    eventType: eventType || 'ACTIVITY',
    tag: `study-with-game-${eventType || 'ACTIVITY'}`,
    // A notification click opens the Study (ChatGPT) screen, never private
    // Chat. The app also accepts the legacy `open=chat` value.
    url: '/?open=study'
  });

  await Promise.all(
    subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth }
          },
          payload,
          { TTL: 3600, urgency: 'high' }
        );
        result.sent += 1;
      } catch (error: any) {
        if (error?.statusCode === 404 || error?.statusCode === 410) {
          await prisma.pushSubscription
            .delete({ where: { id: subscription.id } })
            .catch(() => {});
          result.removed += 1;
        } else {
          result.failed += 1;
          console.error('Web Push delivery failed', error?.message || error);
        }
      }
    })
  );

  if (!result.sent && !result.failed && result.removed) {
    result.reason = 'expired-subscriptions-removed';
  }
  return result;
}
