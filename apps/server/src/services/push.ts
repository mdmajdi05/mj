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
 */
export async function sendGenericPush(
  userId: string,
  eventType?: string,
  copy?: { title: string; body: string }
) {
  if (!pub || !priv) return;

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
  if (!globalEnabled) return;
  // Host grant must allow notifications; butterfly, sound and Chrome push each
  // have their own user-controlled switch.
  if (access?.chatNotifications === false) return;
  if (access?.adminPushNotifications === false) return;
  if (!preference?.browser) return;

  const subscriptions = await prisma.pushSubscription.findMany({ where: { userId } });
  if (!subscriptions.length) return;

  const resolved = copy ?? (await getNotificationCopy(eventType));
  const payload = JSON.stringify({
    title: resolved.title,
    body: resolved.body,
    eventType: eventType || 'ACTIVITY',
    tag: `study-with-game-${eventType || 'ACTIVITY'}`,
    url: '/?open=chat'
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
      } catch (error: any) {
        if (error?.statusCode === 404 || error?.statusCode === 410) {
          await prisma.pushSubscription
            .delete({ where: { id: subscription.id } })
            .catch(() => {});
        } else {
          console.error('Web Push delivery failed', error?.message || error);
        }
      }
    })
  );
}
