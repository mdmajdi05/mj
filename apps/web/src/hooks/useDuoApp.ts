'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { io, type Socket } from 'socket.io-client';
import { API, api, ApiError } from '@/lib/api';
import { formatUploadLimitFromMb } from '@/lib/uploadLimits';
import {
  cancelChunkedUpload,
  uploadMediaResumable,
  type UploadSnapshot
} from '@/lib/chunkedUpload';
import { browserHasGrant, rememberBrowserGrant, replayBrowserGrants } from '@/lib/browserPermissions';
import { mediaInteractionActive } from '@/lib/mediaGuard';
import {
  createClientId,
  deleteOutbox,
  listOutbox,
  patchOutbox,
  putOutbox,
  type OutboxMessage
} from '@/lib/outbox';
import {
  clearCachedMessages,
  loadCachedMessages,
  saveCachedMessages
} from '@/lib/chatCache';
import type {
  AdminActivity,
  AudioOutput,
  CallSettings,
  CallState,
  CallType,
  Contact,
  ConversationStatus,
  GameMessage,
  IncomingCall,
  Message,
  MessageDestination,
  MessagesPage,
  Notification,
  Permission,
  Preferences,
  Screen,
  Summary,
  User
} from '@/lib/types';

const iceServers = [
  { urls: 'stun:stun.l.google.com:19302' },
  ...(process.env.NEXT_PUBLIC_TURN_URL
    ? [
        {
          urls: process.env.NEXT_PUBLIC_TURN_URL,
          username: process.env.NEXT_PUBLIC_TURN_USERNAME || '',
          credential: process.env.NEXT_PUBLIC_TURN_PASSWORD || ''
        }
      ]
    : [])
];

const defaultPreferences: Preferences = {
  butterfly: true,
  sound: false,
  browser: false,
  activitySharing: false,
  reducedMotion: false,
  defaultPeerMicOn: true,
  chatNotifications: true,
  notificationsAvailable: true,
  pushConfigured: true,
  adminPushNotifications: true,
  adminButterflyNotifications: true,
  adminSoundNotifications: true,
  notificationTexts: {
    NEW_MESSAGE: 'New activity',
    GAME_MESSAGE: 'New activity',
    CALL_INCOMING: 'New activity',
    PERMISSION_REQUEST: 'New permission request',
    ACTIVITY: 'New activity',
    NOTIFICATION_TITLE: 'Study with Game'
  },
  callAcceptText: 'Pay',
  callRejectText: 'Reject'
};

const defaultCallSettings: CallSettings = {
  hostAlwaysHearsGuest: true,
  guestMuteHostPolicy: 'ON_LEAVE_CHAT'
};

/**
 * Combine a freshly fetched page with everything already cached. Incoming rows
 * win by id (they may carry newer read/delivery state), then the list is sorted
 * the same way the server paginates so the oldest message stays first.
 */
function mergeMessageLists(current: Message[], incoming: Message[]): Message[] {
  if (!incoming.length) return current;
  const incomingById = new Map(incoming.map((message) => [message.id, message]));
  const known = new Set(current.map((message) => message.id));
  const merged = current.map((message) => incomingById.get(message.id) ?? message);
  for (const message of incoming) {
    if (!known.has(message.id)) merged.push(message);
  }
  merged.sort((left, right) => {
    const leftTime = Date.parse(left.createdAt) || 0;
    const rightTime = Date.parse(right.createdAt) || 0;
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.id.localeCompare(right.id);
  });
  return merged;
}

/**
 * A local row shown while an outbox entry has not been confirmed by the server.
 * It uses a `local:` id so it can never collide with a real server id.
 */
function optimisticMessage(entry: OutboxMessage, userId: string): Message {
  return {
    id: `local:${entry.clientId}`,
    clientId: entry.clientId,
    content: entry.content,
    senderId: userId,
    createdAt: entry.createdAt,
    destination: entry.destination,
    attachmentId: entry.attachmentId,
    replyToId: entry.replyToId,
    pending: entry.status !== 'failed',
    failed: entry.status === 'failed'
  };
}

/**
 * Merge a confirmed server row, first dropping the optimistic twin created by
 * the outbox. The same message can arrive twice (REST response + socket echo),
 * so reconciliation is keyed by the client-generated id.
 */
function reconcileServerMessage(current: Message[], incoming: Message): Message[] {
  const withoutLocal = incoming.clientId
    ? current.filter(
        (message) =>
          !(
            message.clientId === incoming.clientId &&
            (message.pending || message.failed || message.id.startsWith('local:'))
          )
      )
    : current;
  return mergeMessageLists(withoutLocal, [incoming]);
}

export function useDuoApp() {
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);
  const [screen, setScreenState] = useState<Screen>('HOME');
  const [menuOpen, setMenuOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [gameMessages, setGameMessages] = useState<GameMessage[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [activePeerId, setActivePeerId] = useState('');
  const [authOpen, setAuthOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [inboxUnread, setInboxUnread] = useState(0);
  const [activityUnread, setActivityUnread] = useState(0);
  const [otherOnline, setOtherOnline] = useState(false);
  const [peerLastSeenAt, setPeerLastSeenAt] = useState<string | null>(null);
  const [peerTyping, setPeerTyping] = useState(false);
  const [butterflies, setButterflies] = useState<string[]>([]);
  const [prefs, setPrefs] = useState<Preferences>(defaultPreferences);
  const [conversationStatus, setConversationStatus] = useState<ConversationStatus>('NONE');
  const [activeGame, setActiveGame] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [callState, setCallState] = useState<CallState>('IDLE');
  const [callId, setCallId] = useState('');
  const [callType, setCallType] = useState<CallType>('AUDIO');
  const [callSettings, setCallSettings] = useState<CallSettings>(defaultCallSettings);
  const [localVideoOn, setLocalVideoOn] = useState(false);
  const [remoteVideoOn, setRemoteVideoOn] = useState(false);
  const [cameraFacing, setCameraFacing] = useState<'user' | 'environment'>('user');
  const [localStreamVersion, setLocalStreamVersion] = useState(0);
  const [remoteStreamVersion, setRemoteStreamVersion] = useState(0);
  const [micOn, setMicOn] = useState(true);
  const [micMutedByPeer, setMicMutedByPeer] = useState(false);
  const [remoteMicOn, setRemoteMicOn] = useState<boolean | null>(null);
  const [remotePermissionOn, setRemotePermissionOn] = useState(true);
  const [remoteSpeakerOn, setRemoteSpeakerOn] = useState(true);
  const [callMuted, setCallMuted] = useState(false);
  const [incomingMicRequest, setIncomingMicRequest] = useState(false);
  const [audioOutput, setAudioOutputState] = useState<AudioOutput>('EARPIECE');
  const [bluetoothAvailable, setBluetoothAvailable] = useState(false);
  const micOnRef = useRef(true);
  const callMutedRef = useRef(false);
  const callTypeRef = useRef<CallType>('AUDIO');
  const callSettingsRef = useRef<CallSettings>(defaultCallSettings);
  const localVideoOnRef = useRef(false);
  const cameraFacingRef = useRef<'user' | 'environment'>('user');
  const [callHidden, setCallHidden] = useState(false);
  const [callSeconds, setCallSeconds] = useState(0);
  const [callStartedAt, setCallStartedAt] = useState<number | null>(null);
  const [callReconnectAttempt, setCallReconnectAttempt] = useState(0);
  const [guestMicConsent, setGuestMicConsentState] = useState(false);
  const [chatSessionUnlocked, setChatSessionUnlocked] = useState(false);
  // The server owns the ceiling. 0 means "not loaded yet"; until the live
  // value arrives the server still validates every upload, so there is no
  // hardcoded client fallback that could disagree with the Admin setting.
  const [uploadLimit, setUploadLimit] = useState({
    mb: 0,
    bytes: 0
  });
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const userRef = useRef<User | null>(null);
  const screenRef = useRef<Screen>('HOME');
  const prefsRef = useRef<Preferences>(defaultPreferences);
  const activePeerRef = useRef('');
  const messagesRef = useRef<Message[]>([]);
  const hasMoreMessagesRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const flushingOutboxRef = useRef(false);
  const outboxRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outboxHydratedRef = useRef(false);
  const flushOutboxRef = useRef<() => Promise<void>>(async () => {});
  const butterflyIds = useRef(new Set<string>());
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSignalsRef = useRef<any[]>([]);
  const callIdRef = useRef('');
  const callStateRef = useRef<CallState>('IDLE');
  const callTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const callHiddenRef = useRef(false);
  const lastOfferAtRef = useRef(0);
  const autoAnsweredRef = useRef('');
  const signalQueueRef = useRef<Promise<void>>(Promise.resolve());
  const makingOfferRef = useRef(false);
  const ignoreOfferRef = useRef(false);
  const isSettingRemoteAnswerRef = useRef(false);
  const politeRef = useRef(true);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastIceRestartAtRef = useRef(0);
  const disconnectedByNetworkRef = useRef(false);
  const lastConnectErrorAtRef = useRef(0);
  const attemptIceRestartRef = useRef<() => void>(() => {});
  const recoverAudioRef = useRef<() => void>(() => {});
  const syncVideoTrackRef = useRef<(enabled: boolean) => void>(() => {});
  const applyLeaveChatPolicyRef = useRef<() => void>(() => {});
  const applyLeaveChromePolicyRef = useRef<() => void>(() => {});
  const typingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingSentRef = useRef(false);
  const peerTypingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const privacyOutputRef = useRef<() => Promise<void>>(async () => {});
  const privacyNoticeRef = useRef(false);
  /**
   * Chat access is intentionally memory-only. It is set exclusively by a
   * successful promo-code check and is wiped on refresh, tab hide, screen
   * lock, network loss or leaving Chat. No persisted flag can reopen Chat.
   */
  const chatUnlockedRef = useRef(false);
  const mediaRequestPendingRef = useRef(false);
  const resumingRef = useRef(false);

  userRef.current = user;
  screenRef.current = screen;
  prefsRef.current = prefs;
  activePeerRef.current = activePeerId;
  messagesRef.current = messages;
  hasMoreMessagesRef.current = hasMoreMessages;
  callStateRef.current = callState;
  micOnRef.current = micOn;
  callMutedRef.current = callMuted;
  callHiddenRef.current = callHidden;
  callTypeRef.current = callType;
  callSettingsRef.current = callSettings;
  localVideoOnRef.current = localVideoOn;
  cameraFacingRef.current = cameraFacing;

  const setScreen = useCallback((next: Screen) => {
    screenRef.current = next;
    setScreenState(next);
  }, []);

  const unlockChatSession = useCallback(() => {
    chatUnlockedRef.current = true;
    setChatSessionUnlocked(true);
  }, []);

  const lockChatSession = useCallback(() => {
    // Host access is permanent; only Guests re-enter the promo code.
    if (userRef.current?.role === 'HOST') return;
    chatUnlockedRef.current = false;
    setChatSessionUnlocked(false);
    // Drop decrypted chat content from memory as soon as the session closes.
    setMessages([]);
    setHasMoreMessages(false);
    setLoadingOlder(false);
    loadingOlderRef.current = false;
    setUnread(0);
  }, []);

  const showError = useCallback((message: string) => {
    setError(message);
    setNotice('');
  }, []);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    setError('');
  }, []);

  useEffect(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (!error && !notice) return;
    toastTimerRef.current = setTimeout(() => {
      setError('');
      setNotice('');
    }, 3200);
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [error, notice]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      setGuestMicConsentState(localStorage.getItem('private-duo-mic-consent') === '1');
    } catch {
      // Storage can be unavailable in strict privacy modes.
    }
  }, []);

  const setGuestMicConsent = useCallback((enabled: boolean) => {
    setGuestMicConsentState(enabled);
    try {
      localStorage.setItem('private-duo-mic-consent', enabled ? '1' : '0');
    } catch {
      // The in-memory setting still applies for this session.
    }
  }, []);

  /** Replay browser-level consent for whichever account just logged in. */
  const applyBrowserConsent = useCallback(() => {
    if (browserHasGrant('mic')) {
      setGuestMicConsent(true);
    }
    if (browserHasGrant('mic') || browserHasGrant('notifications') || browserHasGrant('chat')) {
      void replayBrowserGrants();
    }
  }, [setGuestMicConsent]);

  /**
   * Routes the remote audio to the earpiece, the loudspeaker or a Bluetooth
   * output. Browsers that do not support output selection fall back to the
   * device default.
   */
  const applyAudioOutput = useCallback(
    async (mode: AudioOutput) => {
      const audio = remoteAudioRef.current as
        | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
        | null;
      if (!audio) return;
      if (typeof audio.setSinkId !== 'function') {
        if (mode === 'EARPIECE' && !privacyNoticeRef.current) {
          privacyNoticeRef.current = true;
          showNotice(
            'For private listening, connect an earpiece or headphones. This browser does not allow a website to force the speaker off.'
          );
        }
        return;
      }

      try {
        if (mode === 'SPEAKER') {
          await audio.setSinkId('default');
          return;
        }
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outputs = devices.filter((device) => device.kind === 'audiooutput');
        if (mode === 'BLUETOOTH') {
          const bluetooth = outputs.find((device) =>
            /bluetooth|airpods|buds|wireless|bt\b/i.test(device.label)
          );
          if (bluetooth) {
            await audio.setSinkId(bluetooth.deviceId);
            return;
          }
          showNotice(
            'No Bluetooth audio output found. Pair it in the device settings and try again.'
          );
          return;
        }
        const privateDevice = outputs.find((device) =>
          /earpiece|receiver|headset|headphone|earbud/i.test(device.label)
        );
        if (privateDevice) await audio.setSinkId(privateDevice.deviceId);
      } catch {
        // Output routing is not available in every browser.
      }
    },
    [showNotice]
  );

  const setAudioOutput = useCallback(
    (mode: AudioOutput) => {
      setAudioOutputState(mode);
      void applyAudioOutput(mode);
    },
    [applyAudioOutput]
  );

  /**
   * Detects whether a Bluetooth output is available so the Speaker control can
   * offer a dropdown instead of a plain Earpiece/Speaker toggle.
   */
  const refreshAudioOutputs = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setBluetoothAvailable(
        devices.some(
          (device) =>
            device.kind === 'audiooutput' &&
            /bluetooth|airpods|buds|wireless|bt\b/i.test(device.label)
        )
      );
    } catch {
      setBluetoothAvailable(false);
    }
  }, []);

  useEffect(() => {
    void refreshAudioOutputs();
    const media = navigator.mediaDevices;
    if (!media?.addEventListener) return;
    const handler = () => void refreshAudioOutputs();
    media.addEventListener('devicechange', handler);
    return () => media.removeEventListener('devicechange', handler);
  }, [refreshAudioOutputs]);

  useEffect(() => {
    privacyOutputRef.current = () => applyAudioOutput('EARPIECE');
  }, [applyAudioOutput]);

  const playNotificationSound = useCallback(() => {
    const currentPrefs = prefsRef.current;
    if (!currentPrefs.notificationsAvailable) return;
    if (!currentPrefs.chatNotifications) return;
    // The Host can disable the sound notification for this account.
    if (!currentPrefs.adminSoundNotifications) return;
    if (!currentPrefs.sound || currentPrefs.reducedMotion) return;
    try {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) return;
      const context = new AudioContextClass();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.frequency.value = 880;
      gain.gain.value = 0.035;
      oscillator.start();
      oscillator.stop(context.currentTime + 0.14);
      void context.resume().catch(() => undefined);
      setTimeout(() => void context.close().catch(() => undefined), 500);
    } catch {
      // Autoplay policies may block the sound until the user interacts.
    }
  }, []);

  const showBrowserNotification = useCallback((copy?: { title?: string; body?: string }) => {
    const currentPrefs = prefsRef.current;
    if (!currentPrefs.notificationsAvailable) return;
    if (!currentPrefs.chatNotifications) return;
    // The Host can disable the Chrome push notification for this account.
    if (!currentPrefs.adminPushNotifications) return;
    if (!currentPrefs.browser) return;
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    // Host-written copy only — never include message text or the sender.
    const title =
      copy?.title?.trim() ||
      currentPrefs.notificationTexts?.NOTIFICATION_TITLE?.trim() ||
      'Study with Game';
    const body =
      copy?.body?.trim() ||
      currentPrefs.notificationTexts?.NEW_MESSAGE?.trim() ||
      currentPrefs.notificationTexts?.ACTIVITY?.trim() ||
      'New activity';
    const options: NotificationOptions = {
      body,
      tag: 'study-with-game',
      silent: true,
      data: { url: '/?open=study' }
    };
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker
        .getRegistration()
        .then(async (registration) => {
          if (registration) {
            await registration.showNotification(title, options);
          } else {
            new Notification(title, options);
          }
        })
        .catch(() => {
          try {
            new Notification(title, options);
          } catch {
            // Some browsers only allow service-worker notifications.
          }
        });
      return;
    }
    try {
      new Notification(title, options);
    } catch {
      // Notifications are not available in this browser.
    }
  }, []);

  const addButterfly = useCallback((id: string) => {
    // Butterflies follow the same notification gates as sound and Chrome push.
    const currentPrefs = prefsRef.current;
    if (!currentPrefs.notificationsAvailable) return;
    if (!currentPrefs.chatNotifications) return;
    // The Host can disable the butterfly notification for this account.
    if (!currentPrefs.adminButterflyNotifications) return;
    if (!currentPrefs.butterfly || currentPrefs.reducedMotion) return;
    if (butterflyIds.current.has(id)) return;
    butterflyIds.current.add(id);
    setButterflies((current) => [...current.slice(-9), id]);
    window.setTimeout(() => {
      butterflyIds.current.delete(id);
      setButterflies((current) => current.filter((value) => value !== id));
    }, 5200);
  }, []);

  const loadMessages = useCallback(async (options?: { reset?: boolean }) => {
    const current = userRef.current;
    if (!current) return;
    // Refresh proof: only an in-memory promo unlock may load private messages.
    if (!chatUnlockedRef.current) {
      setMessages([]);
      setHasMoreMessages(false);
      hasMoreMessagesRef.current = false;
      return;
    }
    const peerKey = activePeerRef.current || 'default';

    // Hydrate the local cache first. After a refresh the promo gate is still
    // required, but once unlocked the known conversation appears immediately
    // and remains readable while the network request is in flight or offline.
    if (!options?.reset && messagesRef.current.length === 0) {
      const cached = await loadCachedMessages(current.id, peerKey);
      if (cached.length && chatUnlockedRef.current && messagesRef.current.length === 0) {
        const next = mergeMessageLists([], cached);
        messagesRef.current = next;
        setMessages(next);
      }
    }

    // Newest page first; older history is fetched on demand while scrolling up.
    const page = await api<MessagesPage>('/chat/messages?limit=500');
    if (!chatUnlockedRef.current) return;
    const pageOldest = page.messages[0];
    let cachedOldest: Message | null = null;
    if (!options?.reset) {
      for (const message of messagesRef.current) {
        if (message.destination !== 'CHAT') continue;
        if (!cachedOldest || Date.parse(message.createdAt) < Date.parse(cachedOldest.createdAt)) {
          cachedOldest = message;
        }
      }
    }
    // If the cache already reaches further back than this page, keep the known
    // "more history" flag instead of resetting it and refetching duplicates.
    const keepsLoadedHistory = Boolean(
      pageOldest &&
        cachedOldest &&
        Date.parse(cachedOldest.createdAt) < Date.parse(pageOldest.createdAt)
    );
    const previousHasMore = hasMoreMessagesRef.current;
    const nextHasMore = keepsLoadedHistory ? previousHasMore : page.hasMore;
    // Always merge so a socket message that landed while this request was in
    // flight can never be wiped by the page response.
    const next = mergeMessageLists(messagesRef.current, page.messages);
    messagesRef.current = next;
    setMessages(next);
    setHasMoreMessages(nextHasMore);
    hasMoreMessagesRef.current = nextHasMore;
    // Cache only confirmed server rows: optimistic/failed outbox entries stay
    // in the outbox and are replayed after a refresh instead of being frozen.
    void saveCachedMessages(
      current.id,
      peerKey,
      next.filter(
        (message) => message.destination === 'CHAT' && !message.pending && !message.failed
      )
    );
  }, []);

  const loadOlderMessages = useCallback(async () => {
    if (!userRef.current || !chatUnlockedRef.current) return;
    if (loadingOlderRef.current || !hasMoreMessagesRef.current) return;
    // The oldest cached CHAT message is the cursor for the previous page.
    let oldest: Message | null = null;
    for (const message of messagesRef.current) {
      if (message.destination !== 'CHAT') continue;
      if (!oldest || Date.parse(message.createdAt) < Date.parse(oldest.createdAt)) {
        oldest = message;
      }
    }
    if (!oldest) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const params = new URLSearchParams({
        limit: '500',
        before: oldest.createdAt,
        beforeId: oldest.id
      });
      const page = await api<MessagesPage>(`/chat/messages?${params.toString()}`);
      if (!chatUnlockedRef.current) return;
      setMessages((previous) => {
        const next = mergeMessageLists(previous, page.messages);
        messagesRef.current = next;
        return next;
      });
      setHasMoreMessages(page.hasMore);
      hasMoreMessagesRef.current = page.hasMore;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, []);

  const loadInbox = useCallback(async () => {
    const current = userRef.current;
    const rows = await api<GameMessage[]>('/chat/inbox');
    setGameMessages(rows);
    if (current) {
      setInboxUnread(rows.filter((message) => message.senderId !== current.id && !message.readAt).length);
    }
  }, []);

  const loadPermissions = useCallback(async () => {
    setPermissions(await api<Permission[]>('/chat/permissions'));
  }, []);

  const loadNotifications = useCallback(async () => {
    const rows = await api<Notification[]>('/chat/notifications');
    setNotifications(rows);
    setActivityUnread(
      rows.filter(
        (notification) =>
          !notification.readAt && !['NEW_MESSAGE', 'GAME_MESSAGE'].includes(notification.eventType)
      ).length
    );
  }, []);

  const loadContacts = useCallback(async () => {
    const rows = await api<Contact[]>('/chat/contacts');
    setContacts(rows);
    return rows;
  }, []);

  const loadSummary = useCallback(async () => {
    const summary = await api<Summary>('/chat/summary');
    const current = userRef.current;
    setConversationStatus(summary.status);
    setUnread(summary.unreadMessages);
    setInboxUnread(summary.unreadGameMessages);
    setActivityUnread(summary.unreadNotifications);
    if (summary.contacts) setContacts(summary.contacts);
    if (summary.callSettings) {
      setCallSettings(summary.callSettings);
      callSettingsRef.current = summary.callSettings;
    }
    if (summary.peerId !== undefined) setActivePeerId(summary.peerId ?? '');
    setPeerLastSeenAt(summary.peerLastSeenAt ?? null);
    if (current) {
      const peerId = summary.peerId;
      setOtherOnline(
        peerId
          ? summary.onlineUserIds.includes(peerId)
          : summary.onlineUserIds.some((id) => id !== current.id)
      );
    }
    return summary;
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.allSettled([
      loadMessages(),
      loadInbox(),
      loadPermissions(),
      loadNotifications(),
      loadSummary()
    ]);
  }, [loadMessages, loadInbox, loadPermissions, loadNotifications, loadSummary]);

  // The server owns the real ceiling; there is no build-time fallback. This
  // keeps every media kind aligned with the value the Host saved in Admin, and
  // the `media:upload-limit` socket event keeps it live after a change.
  useEffect(() => {
    let active = true;
    api<{ maxUploadMb: number; maxUploadBytes: number }>('/chat/upload-limit')
      .then((limit) => {
        if (!active) return;
        if (
          Number.isFinite(limit.maxUploadBytes) &&
          Number.isFinite(limit.maxUploadMb) &&
          limit.maxUploadBytes >= 0 &&
          limit.maxUploadMb >= 0
        ) {
          // 0 means Unlimited and is a valid, authoritative value.
          setUploadLimit({ mb: limit.maxUploadMb, bytes: limit.maxUploadBytes });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user?.id]);

  const openAuth = useCallback(() => {
    setAuthOpen(true);
  }, []);

  const closeAuth = useCallback(() => {
    setAuthOpen(false);
  }, []);

  const notifyTyping = useCallback((typing: boolean) => {
    const socket = socketRef.current;
    const send = (value: boolean) => {
      typingSentRef.current = value;
      socket?.emit('chat:typing', { typing: value });
    };
    if (typingClearRef.current) {
      clearTimeout(typingClearRef.current);
      typingClearRef.current = null;
    }
    if (typing) {
      if (!typingSentRef.current) send(true);
      typingClearRef.current = setTimeout(() => {
        if (typingSentRef.current) send(false);
      }, 2500);
    } else if (typingSentRef.current) {
      send(false);
    }
  }, []);

  const selectPeer = useCallback(
    async (peerId: string) => {
      await api('/chat/peer', {
        method: 'POST',
        body: JSON.stringify({ peerId })
      });
      setActivePeerId(peerId);
      setMessages([]);
      messagesRef.current = [];
      setHasMoreMessages(false);
      hasMoreMessagesRef.current = false;
      setUnread(0);
      setPeerTyping(false);
      notifyTyping(false);
      await Promise.allSettled([
        loadSummary(),
        loadMessages({ reset: true }),
        loadInbox(),
        loadContacts()
      ]);
    },
    [loadContacts, loadInbox, loadMessages, loadSummary, notifyTyping]
  );

  const navigate = useCallback(
    (next: Screen) => {
      const current = userRef.current;
      if (!current) {
        setAuthOpen(true);
        setMenuOpen(false);
        return;
      }
      // The ONLY way into private Chat is a fresh promo-code check in this
      // browser session. Every other link is redirected to the code screen.
      if (next === 'CHAT' && !chatUnlockedRef.current) {
        setScreen('PROMO');
        setMenuOpen(false);
        void api('/chat/screen', {
          method: 'POST',
          body: JSON.stringify({ screen: 'PROMO' })
        }).catch(() => undefined);
        return;
      }
      if (next === 'ADMIN' && current.role !== 'HOST') {
        showError('Host access only.');
        setMenuOpen(false);
        return;
      }

      const prevScreen = screenRef.current;
      setScreen(next);
      setMenuOpen(false);
      if (prevScreen === 'CHAT' && next !== 'CHAT' && callIdRef.current) {
        applyLeaveChatPolicyRef.current();
      }

      if (next === 'CHAT') {
        setUnread(0);
        void api('/chat/open', { method: 'POST' }).catch((cause) =>
          showError(cause instanceof Error ? cause.message : 'Could not open Chat')
        );
      } else if (next === 'STUDY') {
        void api('/chat/hide', { method: 'POST' }).catch(() => undefined);
      } else {
        void api('/chat/screen', {
          method: 'POST',
          body: JSON.stringify({ screen: next })
        }).catch(() => undefined);
      }

      if (next === 'INBOX') {
        setInboxUnread(0);
        void api('/chat/inbox/read', { method: 'POST' }).catch(() => undefined);
      }
      if (next === 'HOME') {
        void loadNotifications().catch(() => undefined);
        void loadContacts().catch(() => undefined);
        void loadSummary().catch(() => undefined);
      }
    },
    [loadContacts, loadNotifications, loadSummary, setScreen, showError]
  );

  const loginAccount = useCallback(
    async (username: string, password: string) => {
      const account = await api<User>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
      setUser(account);
      userRef.current = account;
      if (account.role === 'HOST') {
        chatUnlockedRef.current = true;
        setChatSessionUnlocked(true);
      }
      setAuthOpen(false);
      setScreen('HOME');
      applyBrowserConsent();
      void api('/chat/screen', {
        method: 'POST',
        body: JSON.stringify({ screen: 'HOME' })
      }).catch(() => undefined);
    },
    [applyBrowserConsent, setScreen]
  );

  const signupAccount = useCallback(
    async (name: string, username: string, password: string) => {
      const account = await api<User>('/auth/signup', {
        method: 'POST',
        body: JSON.stringify({ name, username, password })
      });
      setUser(account);
      userRef.current = account;
      setAuthOpen(false);
      setScreen('HOME');
      applyBrowserConsent();
      void api('/chat/screen', {
        method: 'POST',
        body: JSON.stringify({ screen: 'HOME' })
      }).catch(() => undefined);
    },
    [applyBrowserConsent, setScreen]
  );

  const loginHost = useCallback(
    async (password: string) => {
      const account = await api<User>('/auth/host', {
        method: 'POST',
        body: JSON.stringify({ password })
      });
      setUser(account);
      userRef.current = account;
      chatUnlockedRef.current = true;
      setChatSessionUnlocked(true);
      setScreen('HOME');
      applyBrowserConsent();
      void api('/chat/screen', {
        method: 'POST',
        body: JSON.stringify({ screen: 'HOME' })
      }).catch(() => undefined);
    },
    [applyBrowserConsent, setScreen]
  );

  const logout = useCallback(async () => {
    const activeId = callIdRef.current;
    if (activeId) socketRef.current?.emit('call:leave', { callId: activeId });
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    socketRef.current?.disconnect();
    socketRef.current = null;
    setUser(null);
    userRef.current = null;
    lockChatSession();
    setScreen('HOME');
    setMessages([]);
    messagesRef.current = [];
    setHasMoreMessages(false);
    hasMoreMessagesRef.current = false;
    setGameMessages([]);
    setNotifications([]);
    setPermissions([]);
    setContacts([]);
    setActivePeerId('');
    setAuthOpen(false);
    setIncomingCall(null);
    setCallState('IDLE');
    setCallId('');
    callIdRef.current = '';
  }, [lockChatSession, setScreen]);

  const updatePreference = useCallback(
    async (patch: Partial<Preferences>) => {
      setPrefs((current) => ({ ...current, ...patch }));
      prefsRef.current = { ...prefsRef.current, ...patch };
      try {
        await api('/chat/preferences', {
          method: 'POST',
          body: JSON.stringify(patch)
        });
      } catch (cause) {
        showError(cause instanceof Error ? cause.message : 'Could not save preferences');
      }
    },
    [showError]
  );

  const enableBrowserNotifications = useCallback(async () => {
    if (!prefsRef.current.notificationsAvailable) {
      showError('Notifications are disabled by the Host for everyone.');
      return;
    }
    if (!prefsRef.current.chatNotifications) {
      showError('Chat notifications are disabled by the Host.');
      return;
    }
    // The Host can disable the Chrome push notification for this account.
    if (!prefsRef.current.adminPushNotifications) {
      showError('Chrome push notifications are disabled by the Host for your account.');
      return;
    }
    if (typeof window === 'undefined' || !('Notification' in window)) {
      showError('This browser does not support browser notifications.');
      return;
    }
    if (!window.isSecureContext && window.location.hostname !== 'localhost') {
      showError('Browser notifications need HTTPS. Open the site over a secure connection.');
      return;
    }
    if (Notification.permission === 'denied') {
      showError(
        'Notifications are blocked in Chrome. Open the site settings (lock icon) and allow notifications, then try again.'
      );
      return;
    }

    const permission =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
    if (permission !== 'granted') {
      showError(
        'Notification permission was not granted. Allow notifications from the site settings to receive them.'
      );
      return;
    }

    // The browser now owns this consent for every account on this device.
    rememberBrowserGrant('notifications');

    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        throw new Error('This browser does not support background push notifications.');
      }
      const registration = await navigator.serviceWorker.register(
        API ? `/sw.js?api=${encodeURIComponent(API)}` : '/sw.js'
      );
      await navigator.serviceWorker.ready;
      const keyResponse = await api<{ publicKey: string | null }>('/chat/push/public-key');
      if (!keyResponse.publicKey) {
        throw new Error(
          'Background push is not configured on the server (VAPID keys are missing).'
        );
      }
      const base64 = keyResponse.publicKey.replace(/-/g, '+').replace(/_/g, '/');
      const raw = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
      const applicationServerKey = Uint8Array.from(raw, (character) =>
        character.charCodeAt(0)
      );
      const existing = await registration.pushManager.getSubscription();
      const subscription =
        existing ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey
        }));
      await api('/chat/push/subscribe', {
        method: 'POST',
        body: JSON.stringify(subscription.toJSON())
      });
      await updatePreference({ browser: true });
      showNotice(
        'Chat notifications are enabled. Chrome will show a discreet icon even when this tab is closed.'
      );
    } catch (cause) {
      await updatePreference({ browser: false }).catch(() => undefined);
      showError(
        `Background notifications could not be configured: ${
          cause instanceof Error ? cause.message : 'unknown error'
        }`
      );
    }
  }, [showError, showNotice, updatePreference]);

  const disableBrowserNotifications = useCallback(async () => {
    try {
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (subscription) {
          await api('/chat/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify({ endpoint: subscription.endpoint })
          }).catch(() => undefined);
          await subscription.unsubscribe().catch(() => undefined);
        }
      }
    } finally {
      await updatePreference({ browser: false });
    }
  }, [updatePreference]);

  /* ------------------------------------------------------------------ */
  /* Authentication boot and screen restoration                          */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    let alive = true;
    api<User>('/auth/me')
      .then((account) => {
        if (alive) setUser(account);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setBooting(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    // Production-only app-shell cache. Push enablement registers the same
    // worker with an API hint; this makes the shell available even before the
    // user turns notifications on. Never registered in development so a stale
    // worker cannot shadow hot reloads.
    if (process.env.NODE_ENV !== 'production') return;
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!user) return;
    let alive = true;
    // A reload always lands on the games home. Private Chat and any active
    // call are never restored from the server after a refresh.
    // Host access is permanent. Guests must enter the promo code in this
    // browser session before any private chat content is loaded.
    if (user.role === 'HOST') {
      chatUnlockedRef.current = true;
      setChatSessionUnlocked(true);
    } else {
      chatUnlockedRef.current = false;
      setChatSessionUnlocked(false);
      setMessages([]);
      messagesRef.current = [];
      setHasMoreMessages(false);
      hasMoreMessagesRef.current = false;
      setUnread(0);
    }
    setScreen('HOME');
    applyBrowserConsent();
    void api('/chat/screen', {
      method: 'POST',
      body: JSON.stringify({ screen: 'HOME' })
    }).catch(() => undefined);

    (async () => {
      try {
        const summary = await api<Summary>('/chat/summary');
        if (!alive) return;
        setConversationStatus(summary.status);
        setUnread(0);
        setInboxUnread(summary.unreadGameMessages);
        setActivityUnread(summary.unreadNotifications);
        if (summary.contacts) setContacts(summary.contacts);
        if (summary.callSettings) {
          setCallSettings(summary.callSettings);
          callSettingsRef.current = summary.callSettings;
        }
        if (summary.peerId !== undefined) setActivePeerId(summary.peerId ?? '');
        setPeerLastSeenAt(summary.peerLastSeenAt ?? null);
        setOtherOnline(
          summary.peerId
            ? summary.onlineUserIds.includes(summary.peerId)
            : summary.onlineUserIds.some((id) => id !== user.id)
        );
      } catch {
        // A missing summary is not fatal; the app still starts on HOME.
        if (alive) setScreen('HOME');
      }

      const [prefsResult] = await Promise.allSettled([api<Preferences>('/chat/preferences')]);
      if (alive && prefsResult.status === 'fulfilled') {
        setPrefs(prefsResult.value);
        prefsRef.current = prefsResult.value;
      }
    })();
    return () => {
      alive = false;
    };
  }, [applyBrowserConsent, user?.id, setScreen]);

  /**
   * Notification clicks open the Study (ChatGPT) screen. This deliberately
   * never routes a Guest into private Chat; Chat still requires the promo code.
   * The older `open=chat` value stays supported for already-delivered pushes.
   */
  useEffect(() => {
    if (!user || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const open = params.get('open');
    if (open !== 'chat' && open !== 'study') return;
    params.delete('open');
    const query = params.toString();
    window.history.replaceState(
      {},
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
    );
    // The push notification click opens the ChatGPT screen, not the in-app chat.
    setScreen('STUDY');
  }, [user?.id, user?.role, setScreen]);

  /**
   * Defence in depth for the promo gate: even if a future link or socket
   * handler tries to switch a Guest to Chat, the private screen is refused
   * until this browser session has validated the promo code.
   */
  useEffect(() => {
    if (!user) return;
    if (
      user.role !== 'HOST' &&
      screen === 'CHAT' &&
      !chatUnlockedRef.current
    ) {
      setScreen('PROMO');
    }
  }, [screen, user, chatSessionUnlocked, setScreen]);

  useEffect(() => {
    if (!user) return;
    void refreshAll();
  }, [user?.id, refreshAll]);

  useEffect(() => {
    if (!user) return;
    if (screen !== 'CHAT') return;
    const current = userRef.current;
    if (!current) return;
    for (const message of messages) {
      if (message.senderId !== current.id && !message.readAt) {
        socketRef.current?.emit('message:read', message.id);
      }
    }
    setUnread(0);
  }, [screen, messages, user]);

  useEffect(() => {
    if (remoteAudioRef.current) remoteAudioRef.current.muted = callMuted;
  }, [callMuted]);

  /* ------------------------------------------------------------------ */
  /* WebRTC                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Signalling is serialised. Offers, answers and ICE candidates can arrive in
   * any order (especially after a reconnect or an ICE restart), and running two
   * `setRemoteDescription` calls at once leaves the peer in an unusable state.
   */
  const handleSignal = useCallback((payload: any) => {
    if (!payload?.kind) return;
    // Never let a late signal from an old call take over the current session.
    if (payload.callId && callIdRef.current && payload.callId !== callIdRef.current) return;
    if (payload.callId && !callIdRef.current) {
      callIdRef.current = payload.callId;
      setCallId(payload.callId);
    }

    signalQueueRef.current = signalQueueRef.current
      .then(async () => {
        // The call may have ended while this signal waited in the queue.
        if (payload.callId && payload.callId !== callIdRef.current) return;
        const peer = pcRef.current;
        if (!peer) {
          pendingSignalsRef.current.push(payload);
          return;
        }
        if (payload.kind === 'ice' && !peer.remoteDescription) {
          pendingSignalsRef.current.push(payload);
          return;
        }

        const description = payload.signal as RTCSessionDescriptionInit;
        if (payload.kind === 'offer') {
          // Perfect negotiation: on a glare the impolite side keeps its own
          // offer, while the polite side rolls back and answers. Without this
          // two ICE restarts at the same time can permanently wedge the call.
          const readyForOffer =
            !makingOfferRef.current &&
            (peer.signalingState === 'stable' || isSettingRemoteAnswerRef.current);
          const offerCollision = !readyForOffer;
          ignoreOfferRef.current = !politeRef.current && offerCollision;
          if (ignoreOfferRef.current) return;
          if (offerCollision) {
            await peer.setLocalDescription({ type: 'rollback' });
          }
          await peer.setRemoteDescription(description);
          const answer = await peer.createAnswer();
          await peer.setLocalDescription(answer);
          socketRef.current?.emit('call:signal', {
            callId: callIdRef.current,
            kind: 'answer',
            signal: peer.localDescription ?? answer
          });
        } else if (payload.kind === 'answer') {
          isSettingRemoteAnswerRef.current = true;
          try {
            await peer.setRemoteDescription(description);
          } finally {
            isSettingRemoteAnswerRef.current = false;
          }
        } else if (payload.kind === 'ice') {
          try {
            await peer.addIceCandidate(description as RTCIceCandidateInit);
          } catch (error) {
            if (!ignoreOfferRef.current) {
              console.warn('Ignored a stale ICE candidate', error);
            }
          }
        }

        if (peer.remoteDescription) {
          const queued = pendingSignalsRef.current.splice(0);
          for (const item of queued) {
            if (item.kind === 'ice') {
              await peer.addIceCandidate(item.signal).catch(() => undefined);
            }
          }
        }
      })
      .catch((cause) => {
        console.error('WebRTC signalling error', cause);
      });
  }, []);

  const sendOffer = useCallback(async (iceRestart = false) => {
    const peer = pcRef.current;
    const id = callIdRef.current;
    if (!peer || !id || peer.signalingState === 'closed') return;
    if (makingOfferRef.current) return;
    const now = Date.now();
    // A previous offer can be left unanswered when the network drops exactly
    // during negotiation. After a grace period, roll it back so the reconnect
    // watchdog can start a fresh negotiation instead of being stuck forever.
    if (peer.signalingState === 'have-local-offer') {
      if (!iceRestart || now - lastOfferAtRef.current < 5_000) return;
      try {
        await peer.setLocalDescription({ type: 'rollback' });
      } catch {
        return;
      }
    }
    if (peer.signalingState !== 'stable') return;
    // A repeated click or watchdog tick must not create a burst of offers.
    if (!iceRestart && now - lastOfferAtRef.current < 700) return;
    makingOfferRef.current = true;
    try {
      if (iceRestart) {
        peer.restartIce();
        lastIceRestartAtRef.current = now;
      }
      const offer = await peer.createOffer({
        iceRestart,
        offerToReceiveAudio: true,
        ...(callTypeRef.current === 'VIDEO' || localVideoOnRef.current
          ? { offerToReceiveVideo: true }
          : {})
      });
      await peer.setLocalDescription(offer);
      lastOfferAtRef.current = Date.now();
      socketRef.current?.emit('call:signal', {
        callId: id,
        kind: 'offer',
        signal: peer.localDescription ?? offer
      });
    } catch (cause) {
      // A signalling-state race is expected during an ICE restart; the
      // watchdog will retry. Log only genuinely unexpected failures.
      if ((cause as { name?: string })?.name !== 'InvalidStateError') {
        console.error('Could not create call offer', cause);
      }
    } finally {
      makingOfferRef.current = false;
    }
  }, []);

  /**
   * One ICE-restart attempt. Both accounts may call this: perfect negotiation
   * resolves the case where both sides notice the drop at the same time.
   */
  const attemptIceRestart = useCallback(async () => {
    if (!callIdRef.current) return;
    const peer = pcRef.current;
    if (!peer || peer.signalingState === 'closed') return;
    const now = Date.now();
    if (now - lastIceRestartAtRef.current < 700) return;
    lastIceRestartAtRef.current = now;
    if (peer.connectionState !== 'connected') setCallState('RECONNECTING');
    // Without a signalling channel an offer would only sit in the socket
    // buffer and arrive stale. The watchdog waits for the reconnect.
    if (!socketRef.current?.connected) return;
    // Refresh server-side presence as well, so the other side learns that this
    // participant is available again even if the P2P path recovers directly.
    socketRef.current.emit('call:rejoin', { callId: callIdRef.current });
    await sendOffer(true);
  }, [sendOffer]);

  const attachPeerHandlers = useCallback((peer: RTCPeerConnection) => {
    peer.ontrack = (event) => {
      const remoteStream = remoteStreamRef.current ?? new MediaStream();
      remoteStreamRef.current = remoteStream;
      for (const existingTrack of remoteStream.getTracks()) {
        if (existingTrack.kind === event.track.kind && existingTrack.id !== event.track.id) {
          remoteStream.removeTrack(existingTrack);
        }
      }
      if (!remoteStream.getTracks().some((track) => track.id === event.track.id)) {
        remoteStream.addTrack(event.track);
      }
      event.track.onended = () => setRemoteStreamVersion((value) => value + 1);
      event.track.onmute = () => setRemoteStreamVersion((value) => value + 1);
      event.track.onunmute = () => setRemoteStreamVersion((value) => value + 1);
      setRemoteStreamVersion((value) => value + 1);

      const audio = remoteAudioRef.current;
      if (audio) {
        if (audio.srcObject !== remoteStream) audio.srcObject = remoteStream;
        audio.muted = callMutedRef.current;
        // Autoplay can be refused until the user interacts with the page.
        // `playRemoteAudio` retries on visibility changes and user gestures.
        void audio.play().catch(() => undefined);
        void privacyOutputRef.current?.();
      }
    };
    peer.onicecandidate = (event) => {
      if (!event.candidate || !callIdRef.current) return;
      const candidate =
        typeof event.candidate.toJSON === 'function'
          ? event.candidate.toJSON()
          : event.candidate;
      socketRef.current?.emit('call:signal', {
        callId: callIdRef.current,
        kind: 'ice',
        signal: candidate
      });
    };

    const refreshConnectionState = () => {
      const connection = peer.connectionState;
      const ice = peer.iceConnectionState;

      if (connection === 'connected' || ice === 'connected' || ice === 'completed') {
        reconnectAttemptsRef.current = 0;
        setCallReconnectAttempt(0);
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        setCallState('ACTIVE');
        const audio = remoteAudioRef.current;
        if (audio) void audio.play().catch(() => undefined);
        return;
      }

      // `failed` will never recover on its own. Restart immediately.
      if (connection === 'failed' || ice === 'failed') {
        if (callIdRef.current) {
          setCallState('RECONNECTING');
          void attemptIceRestart();
        }
        return;
      }

      // A short `disconnected` window is common on mobile handovers. Give the
      // existing path a moment to recover before forcing an ICE restart.
      if (connection === 'disconnected' || ice === 'disconnected') {
        if (!callIdRef.current) return;
        setCallState('RECONNECTING');
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null;
          const current = pcRef.current;
          if (!current || current.connectionState === 'connected') return;
          void attemptIceRestart();
        }, 1500);
      }
    };

    peer.onconnectionstatechange = refreshConnectionState;
    peer.oniceconnectionstatechange = refreshConnectionState;
    peer.onicecandidateerror = (event) => {
      // Non-fatal: some candidates fail while others succeed. The watchdog
      // handles the case where every path fails.
      console.warn('ICE candidate failed', event.errorCode, event.errorText);
    };
  }, [attemptIceRestart]);

  const ensurePeer = useCallback(async (mode?: CallType) => {
    const existing = pcRef.current;
    const targetMode = mode ?? callTypeRef.current;
    const wantVideo = targetMode === 'VIDEO' && localVideoOnRef.current;
    if (existing && localStreamRef.current) {
      if (wantVideo && localStreamRef.current.getVideoTracks().length === 0) {
        try {
          const cam = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: cameraFacingRef.current,
              width: { ideal: 640 },
              height: { ideal: 480 }
            }
          });
          const [videoTrack] = cam.getVideoTracks();
          if (videoTrack) {
            localStreamRef.current.addTrack(videoTrack);
            existing.addTrack(videoTrack, localStreamRef.current);
            setLocalStreamVersion((value) => value + 1);
          }
        } catch {
          localVideoOnRef.current = false;
          setLocalVideoOn(false);
        }
      }
      return existing;
    }
    if (existing && !localStreamRef.current) {
      existing.close();
      pcRef.current = null;
    }

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48_000
    };

    mediaRequestPendingRef.current = true;
    let stream: MediaStream;
    let acquiredVideo = false;
    try {
      if (wantVideo) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: {
              facingMode: cameraFacingRef.current,
              width: { ideal: 640 },
              height: { ideal: 480 }
            }
          });
          acquiredVideo = stream.getVideoTracks().length > 0;
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
          acquiredVideo = false;
          showNotice('Camera unavailable — continuing with audio only.');
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      }
    } finally {
      mediaRequestPendingRef.current = false;
    }
    rememberBrowserGrant('mic');
    localStreamRef.current = stream;
    const tracksEnabled = stream.getAudioTracks().every((track) => track.enabled);
    micOnRef.current = tracksEnabled;
    setMicOn(tracksEnabled);
    localVideoOnRef.current = acquiredVideo;
    setLocalVideoOn(acquiredVideo);
    setLocalStreamVersion((value) => value + 1);

    // The Guest is the polite peer. This is deterministic for both accounts,
    // so simultaneous reconnects always resolve to the same answerer.
    politeRef.current = userRef.current?.role === 'GUEST';

    const peer = new RTCPeerConnection({
      iceServers,
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle'
    });
    pcRef.current = peer;
    stream.getAudioTracks().forEach((track) => {
      // A headset can disappear or the OS can revoke the microphone while a
      // call is running. Re-acquire and continue instead of silently going
      // one-way until the user hangs up.
      track.onended = () => recoverAudioRef.current();
      peer.addTrack(track, stream);
    });
    stream.getVideoTracks().forEach((track) => {
      peer.addTrack(track, stream);
    });
    attachPeerHandlers(peer);

    // The callee may have received the offer before accepting (or before the
    // microphone prompt finished). Process it as soon as the peer exists.
    const pending = pendingSignalsRef.current.splice(0);
    for (const item of pending) handleSignal(item);

    return peer;
  }, [attachPeerHandlers, handleSignal, showNotice]);

  /**
   * Recovers a microphone that the OS/headset removed in the middle of a call.
   * The old track is replaced on the existing sender, so the call keeps its
   * ICE/DTLS session and the remote side hears audio again.
   */
  const recoverLocalAudio = useCallback(async () => {
    if (!callIdRef.current) return;
    const peer = pcRef.current;
    if (!peer) {
      await ensurePeer();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48_000
        }
      });
      const [track] = stream.getAudioTracks();
      if (!track) {
        stream.getTracks().forEach((item) => item.stop());
        return;
      }
      track.enabled = micOnRef.current;
      track.onended = () => recoverAudioRef.current();
      const sender = peer
        .getSenders()
        .find((item) => item.track?.kind === 'audio');
      if (sender) {
        await sender.replaceTrack(track);
      } else {
        peer.addTrack(track, stream);
      }
      const previous = localStreamRef.current;
      previous?.getAudioTracks().forEach((item) => {
        item.onended = null;
        item.stop();
      });
      const existingVideoTracks = previous?.getVideoTracks() ?? [];
      existingVideoTracks.forEach((videoTrack) => stream.addTrack(videoTrack));
      localStreamRef.current = stream;
      setLocalStreamVersion((value) => value + 1);
      rememberBrowserGrant('mic');
      await sendOffer(true);
    } catch (cause) {
      console.error('Could not recover the microphone', cause);
    }
  }, [ensurePeer, sendOffer]);

  recoverAudioRef.current = () => {
    void recoverLocalAudio().catch(() => undefined);
  };
  attemptIceRestartRef.current = () => {
    void attemptIceRestart().catch(() => undefined);
  };

  const closeLocalCall = useCallback(() => {
    pendingSignalsRef.current = [];
    callIdRef.current = '';
    disconnectedByNetworkRef.current = false;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectAttemptsRef.current = 0;
    setCallReconnectAttempt(0);
    makingOfferRef.current = false;
    ignoreOfferRef.current = false;
    isSettingRemoteAnswerRef.current = false;
    pcRef.current?.close();
    pcRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    localStreamRef.current = null;
    remoteStreamRef.current = null;
    setLocalStreamVersion((value) => value + 1);
    setRemoteStreamVersion((value) => value + 1);
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
    setCallState('IDLE');
    setCallId('');
    setCallType('AUDIO');
    callTypeRef.current = 'AUDIO';
    setLocalVideoOn(false);
    localVideoOnRef.current = false;
    setRemoteVideoOn(false);
    setCameraFacing('user');
    cameraFacingRef.current = 'user';
    setIncomingCall(null);
    setRemoteMicOn(null);
    setRemotePermissionOn(true);
    setRemoteSpeakerOn(true);
    setMicMutedByPeer(false);
    setCallSeconds(0);
    setCallStartedAt(null);
    autoAnsweredRef.current = '';
    lastOfferAtRef.current = 0;
    setCallHidden(false);
    setCallMuted(false);
    setIncomingMicRequest(false);
    setAudioOutputState('EARPIECE');
    setMicOn(true);
  }, []);

  const applyDefaultMic = useCallback(() => {
    // Nothing is auto-muted on this side. The server restores the saved mute
    // state right after the session connects, so a refresh never changes it.
    localStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = true;
    });
    micOnRef.current = true;
    setMicOn(true);
    return true;
  }, []);

  const startCall = useCallback(
    async (requestedType: CallType = 'AUDIO') => {
      try {
        if (pcRef.current || localStreamRef.current) closeLocalCall();
        lastOfferAtRef.current = 0;
        reconnectAttemptsRef.current = 0;
        setCallReconnectAttempt(0);
        callTypeRef.current = requestedType;
        setCallType(requestedType);
        localVideoOnRef.current = requestedType === 'VIDEO';
        setLocalVideoOn(requestedType === 'VIDEO');
        await ensurePeer(requestedType);
        applyDefaultMic();
        setCallMuted(false);
        setCallHidden(false);
        setCallStartedAt(null);
        setCallState('CONNECTING');
        socketRef.current?.emit('call:invite', { callType: requestedType });
      } catch (cause) {
        showError(
          `Microphone access is required to continue: ${
            cause instanceof Error ? cause.message : 'permission denied'
          }`
        );
      }
    },
    [applyDefaultMic, closeLocalCall, ensurePeer, showError]
  );

  const acceptCall = useCallback(async () => {
    if (!incomingCall) return;
    try {
      const requestedType: CallType = incomingCall.callType === 'VIDEO' ? 'VIDEO' : 'AUDIO';
      callTypeRef.current = requestedType;
      setCallType(requestedType);
      localVideoOnRef.current = requestedType === 'VIDEO';
      setLocalVideoOn(requestedType === 'VIDEO');
      await ensurePeer(requestedType);
      applyDefaultMic();
      setCallMuted(false);
      setCallHidden(false);
      lastOfferAtRef.current = 0;

      callIdRef.current = incomingCall.callId;
      setCallId(incomingCall.callId);
      const startedAt = incomingCall.createdAt
        ? new Date(incomingCall.createdAt).getTime()
        : Date.now();
      setCallStartedAt(Number.isFinite(startedAt) ? startedAt : Date.now());
      socketRef.current?.emit('call:accept', { callId: incomingCall.callId });
      setIncomingCall(null);
      setCallState('CONNECTING');
      // Host/Guest microphone state comes from the server's call:mic-state:
      // the Host stays muted until the Guest allows it, and the Guest's own
      // microphone is never muted by the session itself.

      const queued = pendingSignalsRef.current.splice(0);
      for (const item of queued) await handleSignal(item);
      // If the caller's offer was lost (socket drop while ringing), this side
      // still starts negotiation. Perfect negotiation resolves a race.
      await sendOffer(false);
    } catch (cause) {
      showError(
        `Microphone permission is required: ${
          cause instanceof Error ? cause.message : 'permission denied'
        }`
      );
    }
  }, [applyDefaultMic, ensurePeer, handleSignal, incomingCall, sendOffer, showError]);

  const resumeCall = useCallback(async () => {
    if (resumingRef.current) return;
    const id = callIdRef.current;
    if (!id) {
      await startCall(callTypeRef.current);
      return;
    }
    resumingRef.current = true;
    try {
      await ensurePeer(callTypeRef.current);
      setCallState('RECONNECTING');
      const networkDropped = disconnectedByNetworkRef.current;
      disconnectedByNetworkRef.current = false;
      socketRef.current?.emit('call:rejoin', {
        callId: id,
        ...(networkDropped ? { networkDropped: true } : {})
      });
      // Both sides may restart ICE. The old implementation only let the Host
      // recover, which left the call stuck if the Host was the one offline.
      await attemptIceRestart();
    } catch (cause) {
      setCallState('RECONNECTING');
      showError(
        `Tap again to reconnect: ${
          cause instanceof Error ? cause.message : 'microphone unavailable'
        }`
      );
    } finally {
      resumingRef.current = false;
    }
  }, [attemptIceRestart, ensurePeer, showError, startCall]);

  const declineIncoming = useCallback(() => {
    if (incomingCall) {
      socketRef.current?.emit('call:decline', { callId: incomingCall.callId });
    }
    closeLocalCall();
  }, [closeLocalCall, incomingCall]);

  const hangup = useCallback(() => {
    const activeId = callIdRef.current;
    // Always tell the server. It decides the semantics: the Host ends the
    // session for good, while the Guest only marks itself away. Without this a
    // Guest pressing End left the Host waiting on a call that is already gone.
    if (activeId) socketRef.current?.emit('call:end', { callId: activeId });
    closeLocalCall();
  }, [closeLocalCall]);

  const setLocalMic = useCallback((enabled: boolean) => {
    localStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
    micOnRef.current = enabled;
    setMicOn(enabled);
    if (callIdRef.current) {
      socketRef.current?.emit('call:mic-status', {
        callId: callIdRef.current,
        enabled
      });
    }
  }, []);

  /**
   * My speaker: whether this side hears the other participant. Only this side
   * can change it; the other side can ask, never force it.
   */
  const setMySpeaker = useCallback(
    (enabled: boolean) => {
      callMutedRef.current = !enabled;
      setCallMuted(!enabled);
      if (callIdRef.current) {
        socketRef.current?.emit('call:speaker-status', {
          callId: callIdRef.current,
          enabled
        });
      }
      if (enabled) void applyAudioOutput(audioOutput);
    },
    [applyAudioOutput, audioOutput]
  );

  /**
   * The other participant's microphone: whether their voice reaches this
   * side. Whoever turns it off must turn it back on.
   */
  const setPeerMic = useCallback((enabled: boolean) => {
    if (!callIdRef.current) return;
    socketRef.current?.emit('call:remote-mic', { enabled });
    setRemoteMicOn(enabled);
  }, []);

  const togglePeerMic = useCallback(() => {
    setPeerMic(remoteMicOn === false);
  }, [remoteMicOn, setPeerMic]);

  /** Kept for the offer button: toggles what this side hears. */
  const toggleHostAudio = useCallback(() => {
    setMySpeaker(callMutedRef.current);
  }, [setMySpeaker]);

  /** Unmute my speaker and release the other mic I had muted. */
  const resumeListening = useCallback(() => {
    setMySpeaker(true);
    setPeerMic(true);
  }, [setMySpeaker, setPeerMic]);

  /**
   * Leaving the private surface only disables the other participant's
   * microphone. This side's own microphone and speaker stay exactly as they
   * were; coming back re-enables the other mic with an explicit UNMUTE.
   */
  const pauseAudioForPrivacy = useCallback(() => {
    if (!callIdRef.current) return;
    socketRef.current?.emit('call:remote-mic', { enabled: false });
    setRemotePermissionOn(false);
    setRemoteMicOn(false);
  }, []);

  /**
   * Applies the Host-managed leave-Chat rules:
   * - Guest leaving Chat: keeps Guest mic ON if `hostAlwaysHearsGuest` is true,
   *   and mutes Host for Guest if `guestMuteHostPolicy === 'ON_LEAVE_CHAT'`.
   * - Host leaving Chat: keeps Guest mic unmuted if `hostAlwaysHearsGuest` is true.
   */
  const applyLeaveChatPolicy = useCallback(() => {
    if (!callIdRef.current) return;
    const role = userRef.current?.role;
    const settings = callSettingsRef.current;
    if (role === 'GUEST') {
      if (!settings.hostAlwaysHearsGuest) {
        setLocalMic(false);
      }
      if (settings.guestMuteHostPolicy === 'ON_LEAVE_CHAT') {
        pauseAudioForPrivacy();
      }
      return;
    }
    if (!settings.hostAlwaysHearsGuest) {
      pauseAudioForPrivacy();
    }
  }, [pauseAudioForPrivacy, setLocalMic]);

  /**
   * Applies the Host-managed leave-Chrome (tab hidden / app switch) rules:
   * - Guest leaving Chrome: keeps Guest mic ON if `hostAlwaysHearsGuest` is true,
   *   and mutes Host for Guest if `guestMuteHostPolicy` is ON_LEAVE_CHAT or ON_LEAVE_CHROME.
   */
  const applyLeaveChromePolicy = useCallback(() => {
    if (!callIdRef.current) return;
    const role = userRef.current?.role;
    const settings = callSettingsRef.current;
    if (role === 'GUEST') {
      if (!settings.hostAlwaysHearsGuest) {
        setLocalMic(false);
      }
      if (
        settings.guestMuteHostPolicy === 'ON_LEAVE_CHAT' ||
        settings.guestMuteHostPolicy === 'ON_LEAVE_CHROME'
      ) {
        pauseAudioForPrivacy();
      }
    }
  }, [pauseAudioForPrivacy, setLocalMic]);

  applyLeaveChatPolicyRef.current = applyLeaveChatPolicy;
  applyLeaveChromePolicyRef.current = applyLeaveChromePolicy;

  const setLocalVideoTrack = useCallback(
    async (enabled: boolean, options?: { notifyServer?: boolean }) => {
      if (!callIdRef.current) return;
      const peer = pcRef.current;
      const stream = localStreamRef.current;
      const notifyServer = options?.notifyServer !== false;

      if (!enabled) {
        stream?.getVideoTracks().forEach((track) => {
          track.onended = null;
          track.stop();
          stream.removeTrack(track);
        });
        if (peer) {
          for (const sender of peer.getSenders()) {
            if (sender.track?.kind === 'video') {
              await sender.replaceTrack(null).catch(() => undefined);
            }
          }
        }
        localVideoOnRef.current = false;
        setLocalVideoOn(false);
        setLocalStreamVersion((value) => value + 1);
        if (notifyServer) {
          socketRef.current?.emit('call:video-status', {
            callId: callIdRef.current,
            enabled: false
          });
        }
        return;
      }

      try {
        mediaRequestPendingRef.current = true;
        const cam = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: cameraFacingRef.current,
            width: { ideal: 640 },
            height: { ideal: 480 }
          }
        });
        const [videoTrack] = cam.getVideoTracks();
        if (!videoTrack) {
          cam.getTracks().forEach((track) => track.stop());
          return;
        }
        const targetStream = stream ?? new MediaStream();
        localStreamRef.current = targetStream;
        targetStream.getVideoTracks().forEach((track) => {
          track.onended = null;
          track.stop();
          targetStream.removeTrack(track);
        });
        targetStream.addTrack(videoTrack);

        if (peer) {
          const videoSender = peer
            .getSenders()
            .find((sender) => sender.track?.kind === 'video')
            ?? peer
              .getTransceivers()
              .find((transceiver) => transceiver.receiver.track?.kind === 'video')?.sender;
          if (videoSender) {
            await videoSender.replaceTrack(videoTrack);
          } else {
            peer.addTrack(videoTrack, targetStream);
            await sendOffer(false);
          }
        }

        localVideoOnRef.current = true;
        setLocalVideoOn(true);
        if (callTypeRef.current !== 'VIDEO') {
          callTypeRef.current = 'VIDEO';
          setCallType('VIDEO');
        }
        setLocalStreamVersion((value) => value + 1);
        if (notifyServer) {
          socketRef.current?.emit('call:video-status', {
            callId: callIdRef.current,
            enabled: true
          });
        }
      } catch (cause) {
        localVideoOnRef.current = false;
        setLocalVideoOn(false);
        if (notifyServer) {
          showError(
            `Camera unavailable: ${cause instanceof Error ? cause.message : 'permission denied'}`
          );
          socketRef.current?.emit('call:video-status', {
            callId: callIdRef.current,
            enabled: false
          });
        }
      } finally {
        mediaRequestPendingRef.current = false;
      }
    },
    [sendOffer, showError]
  );

  const toggleVideo = useCallback(() => {
    void setLocalVideoTrack(!localVideoOnRef.current, { notifyServer: true });
  }, [setLocalVideoTrack]);

  const switchCamera = useCallback(async () => {
    const nextFacing = cameraFacingRef.current === 'user' ? 'environment' : 'user';
    cameraFacingRef.current = nextFacing;
    setCameraFacing(nextFacing);
    if (!localVideoOnRef.current || !callIdRef.current) return;
    await setLocalVideoTrack(true, { notifyServer: false });
  }, [setLocalVideoTrack]);

  syncVideoTrackRef.current = (enabled: boolean) => {
    const hasLiveVideo = Boolean(
      localStreamRef.current?.getVideoTracks().some((track) => track.readyState === 'live')
    );
    if (enabled && !hasLiveVideo) {
      void setLocalVideoTrack(true, { notifyServer: false });
    } else if (!enabled && hasLiveVideo) {
      void setLocalVideoTrack(false, { notifyServer: false });
    }
  };

  /** Either side may ask to be audible again; the other side decides. */
  const requestAudioPermission = useCallback(() => {
    if (!callIdRef.current) return;
    socketRef.current?.emit('call:mic-request', { callId: callIdRef.current });
    showNotice('Request sent.');
  }, [showNotice]);

  const requestHostAudioPermission = requestAudioPermission;

  const acceptMicRequest = useCallback(() => {
    setIncomingMicRequest(false);
    if (callIdRef.current) {
      socketRef.current?.emit('call:mic-request:answer', {
        callId: callIdRef.current,
        accepted: true
      });
    }
    callMutedRef.current = false;
    setCallMuted(false);
    void applyAudioOutput(audioOutput);
  }, [applyAudioOutput, audioOutput]);

  const declineMicRequest = useCallback(() => {
    setIncomingMicRequest(false);
    if (callIdRef.current) {
      socketRef.current?.emit('call:mic-request:answer', {
        callId: callIdRef.current,
        accepted: false
      });
    }
  }, []);

  /** Explicit Chat close: apply leave-chat policy, forget the chat session, go home. */
  const closePrivateChat = useCallback(() => {
    applyLeaveChatPolicy();
    lockChatSession();
    setScreen('HOME');
    void api('/chat/screen', {
      method: 'POST',
      body: JSON.stringify({ screen: 'HOME' })
    }).catch(() => undefined);
  }, [applyLeaveChatPolicy, lockChatSession, setScreen]);

  const toggleMic = useCallback(() => {
    // The other participant muted this microphone: only they can restore it.
    if (micMutedByPeer) {
      showNotice('The other participant muted your mic. Send a request instead.');
      return;
    }
    // Read the live track state, not just React state, so a single tap always
    // flips the microphone regardless of earlier remote changes.
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    const currentlyEnabled = tracks.length
      ? tracks.some((track) => track.enabled)
      : micOnRef.current;
    setLocalMic(!currentlyEnabled);
  }, [micMutedByPeer, setLocalMic, showNotice]);

  /** Explicit "step away" control: silence the other side for now. */
  const guestDone = pauseAudioForPrivacy;

  const hideCall = useCallback(() => {
    setCallHidden(true);
    applyLeaveChatPolicy();
  }, [applyLeaveChatPolicy]);

  const returnToCall = useCallback(() => {
    setCallHidden(false);
    resumeListening();
  }, [resumeListening]);

  /** Re-creates the audio connection after a refresh or network drop. */
  const resumeSessionIfNeeded = useCallback(async () => {
    if (!callIdRef.current) return;
    if (pcRef.current?.connectionState === 'connected') return;
    if (!pcRef.current) {
      await resumeCall();
      return;
    }
    // The peer exists but may be in a failed/one-way state. Restarting ICE is
    // cheap and idempotent; the watchdog keeps retrying until media is back.
    attemptIceRestartRef.current();
  }, [resumeCall]);

  // An active audio session keeps running across screens (including Home and
  // Admin) so the user can background the app without losing the call. Only a
  // deliberate "close chat" control pauses the peer's microphone.
  useEffect(() => {
    if (callIdRef.current) return;
    if (screen === 'CHAT' || screen === 'STUDY') return;
    pauseAudioForPrivacy();
  }, [screen, pauseAudioForPrivacy]);

  const callAction = useCallback(
    async (requestedType: CallType = 'AUDIO') => {
      const state = callStateRef.current;
      if (state === 'ACTIVE') return;
      if (state === 'RECONNECTING') {
        await resumeCall();
        return;
      }
      if (state === 'CONNECTING' || state === 'RINGING') return;
      await startCall(requestedType);
    },
    [resumeCall, startCall]
  );

  const enterStudyMode = useCallback(() => {
    // Chat stays hidden; whether audio pauses follows the Host's leave-Chat policy.
    applyLeaveChatPolicy();
    lockChatSession();
    navigate('STUDY');
  }, [applyLeaveChatPolicy, lockChatSession, navigate]);

  const playRemoteAudio = useCallback(() => {
    if (!remoteAudioRef.current) return;
    remoteAudioRef.current.muted = callMuted;
    void remoteAudioRef.current.play().catch(() => undefined);
  }, [callMuted]);

  const remoteMic = useCallback(
    (enabled: boolean) => {
      socketRef.current?.emit('call:remote-mic', { enabled });
    },
    []
  );

  // Mobile browsers may refuse autoplay after the tab has been in the
  // background. The first user interaction is a guaranteed gesture, so use it
  // to re-arm the remote audio element without changing the call state.
  useEffect(() => {
    const resume = () => {
      if (callIdRef.current) playRemoteAudio();
    };
    window.addEventListener('pointerdown', resume, { passive: true });
    window.addEventListener('keydown', resume);
    return () => {
      window.removeEventListener('pointerdown', resume);
      window.removeEventListener('keydown', resume);
    };
  }, [playRemoteAudio]);

  useEffect(() => {
    if (!callStartedAt) {
      if (callTimerRef.current) clearInterval(callTimerRef.current);
      return;
    }
    const tick = () =>
      setCallSeconds(Math.max(0, Math.floor((Date.now() - callStartedAt) / 1000)));
    tick();
    callTimerRef.current = setInterval(tick, 1000);
    return () => {
      if (callTimerRef.current) clearInterval(callTimerRef.current);
    };
  }, [callStartedAt]);

  /**
   * If initial negotiation stalls (a lost offer, a blocked ICE path or a
   * browser that never transitions to `failed`), hand control to the unlimited
   * reconnect loop instead of leaving the UI stuck on "Connecting" forever.
   */
  useEffect(() => {
    if (callState !== 'CONNECTING' || !callId) return;
    const timer = setTimeout(() => {
      if (callIdRef.current && pcRef.current?.connectionState !== 'connected') {
        setCallState('RECONNECTING');
      }
    }, 8_000);
    return () => clearTimeout(timer);
  }, [callState, callId]);

  /**
   * Unlimited reconnect loop. As long as the server still reports the session
   * as live, this keeps retrying with exponential backoff (1s → 15s) and never
   * gives up on its own. Only an explicit end/decline changes the call id or
   * tears the peer down, which stops this loop.
   */
  useEffect(() => {
    if (callState !== 'RECONNECTING' || !callId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = (delay: number) => {
      if (cancelled) return;
      timer = setTimeout(() => void run(), delay);
    };

    const run = async () => {
      if (cancelled || !callIdRef.current) return;
      reconnectAttemptsRef.current += 1;
      setCallReconnectAttempt(reconnectAttemptsRef.current);
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        try {
          if (!pcRef.current) await ensurePeer(callTypeRef.current);
        } catch {
          // The microphone can be temporarily unavailable while the OS finishes
          // a device switch. Keep the session alive and try again on the next tick.
        }
        if (cancelled || !callIdRef.current) return;
        if (socketRef.current?.connected) {
          await attemptIceRestart();
        }
      }
      if (cancelled || !callIdRef.current) return;
      const delay = Math.min(
        15_000,
        1_000 * 2 ** Math.min(reconnectAttemptsRef.current - 1, 4)
      );
      schedule(delay);
    };

    schedule(500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [callState, callId, ensurePeer, attemptIceRestart]);

  useEffect(() => {
    if (callState === 'ACTIVE') {
      void applyAudioOutput(audioOutput);
      void refreshAudioOutputs();
    }
  }, [callState, applyAudioOutput, audioOutput, refreshAudioOutputs]);

  useEffect(() => {
    if (!incomingCall) autoAnsweredRef.current = '';
  }, [incomingCall]);

  /* ------------------------------------------------------------------ */
  /* Real-time socket                                                    */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    if (!user) return;
    const socket = io(API || window.location.origin, {
      withCredentials: true,
      transports: ['websocket', 'polling'],
      // A call must not be lost because a phone roamed between networks,
      // locked its screen or slept for a while. Keep trying forever; the call
      // itself ends only when the Host ends it or the call record is retired.
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5000,
      randomizationFactor: 0.3,
      timeout: 20000
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      // Resume an existing session (for example after a network drop) without
      // opening any private content. If this side's internet dropped, notify
      // the server so the peer enters mute mode until this side unmutes them.
      const networkDropped = disconnectedByNetworkRef.current;
      disconnectedByNetworkRef.current = false;
      socket.emit('call:rejoin', {
        ...(callIdRef.current ? { callId: callIdRef.current } : {}),
        ...(networkDropped ? { networkDropped: true } : {})
      });
      if (callIdRef.current) {
        lastIceRestartAtRef.current = 0;
        if (pcRef.current?.connectionState !== 'connected') {
          setCallState((current) => (current === 'IDLE' ? current : 'RECONNECTING'));
          // Nudge WebRTC once the signalling channel is back. The watchdog
          // keeps retrying this until media is genuinely connected.
          setTimeout(() => {
            if (callIdRef.current) attemptIceRestartRef.current();
          }, 300);
        }
      }
      // Re-read the Host-managed ceiling and calling policy after every reconnect.
      void api<{ maxUploadMb: number; maxUploadBytes: number }>('/chat/upload-limit')
        .then((limit) => {
          if (
            Number.isFinite(limit.maxUploadMb) &&
            Number.isFinite(limit.maxUploadBytes) &&
            limit.maxUploadMb >= 0 &&
            limit.maxUploadBytes >= 0
          ) {
            // 0 means Unlimited; never keep a stale cap after reconnect.
            setUploadLimit({ mb: limit.maxUploadMb, bytes: limit.maxUploadBytes });
          }
        })
        .catch(() => undefined);
      void api<CallSettings>('/chat/call-settings')
        .then((settings) => {
          setCallSettings(settings);
          callSettingsRef.current = settings;
        })
        .catch(() => undefined);
    });

    socket.on('disconnect', (reason) => {
      // A dropped socket never ends an audio/video session. The server keeps an
      // ACTIVE call alive, the client keeps retrying forever in RECONNECTING
      // wait mode, and the server restores exact state on rejoin.
      if (callIdRef.current) {
        if (reason !== 'io client disconnect') {
          disconnectedByNetworkRef.current = true;
          setCallState((current) => (current === 'IDLE' ? current : 'RECONNECTING'));
        }
        // Hide private chat content on a real background/lock, without ending the call.
        if (document.visibilityState === 'hidden') lockChatSession();
        return;
      }
      lockChatSession();
      setScreen('HOME');
      void api('/chat/screen', {
        method: 'POST',
        body: JSON.stringify({ screen: 'HOME' })
      }).catch(() => undefined);
    });

    socket.on('connect_error', () => {
      const now = Date.now();
      if (callIdRef.current && now - lastConnectErrorAtRef.current < 15_000) return;
      lastConnectErrorAtRef.current = now;
      showError('Live connection unavailable. Check the API and network configuration.');
    });
    socket.on('connect', () => {
      // Reconnect catch-up: merge anything created while the socket was down so
      // live chat never silently skips messages.
      if (!chatUnlockedRef.current) return;
      void loadMessages().catch(() => undefined);
      void loadSummary().catch(() => undefined);
    });
    socket.on('message:error', (payload: any) => showError(payload?.error || 'Message failed'));
    socket.on('game:error', (payload: any) => showError(payload?.error || 'Game event failed'));

    socket.on('message:new', (message: Message) => {
      // Never keep private message content in memory unless Chat was opened
      // with a valid promo code in this session.
      if (!chatUnlockedRef.current) return;
      const current = userRef.current;
      if (
        current?.role === 'HOST' &&
        message.senderId !== current.id &&
        message.senderId !== activePeerRef.current
      ) {
        // A chat that was removed from the list (or another Guest) has sent a
        // message. Switch to that conversation so the Host really receives it.
        void selectPeer(message.senderId).catch(() => undefined);
        void loadContacts().catch(() => undefined);
        return;
      }
      setMessages((currentMessages) =>
        currentMessages.some((item) => item.id === message.id)
          ? currentMessages
          : [...currentMessages, message]
      );
      if (current && message.senderId !== current.id) {
        setPeerTyping(false);
        if (peerTypingClearRef.current) clearTimeout(peerTypingClearRef.current);
      }
      if (current && message.senderId !== current.id && screenRef.current !== 'CHAT') {
        setUnread((value) => value + 1);
      }
      void loadContacts().catch(() => undefined);
    });

    socket.on('message:updated', (message: Message) => {
      setMessages((current) =>
        current.map((item) => (item.id === message.id ? { ...item, ...message } : item))
      );
    });

    socket.on('messages:recovered', () => {
      void loadMessages().catch(() => undefined);
    });

    socket.on('contacts:updated', () => {
      void loadContacts().catch(() => undefined);
      void loadSummary().catch(() => undefined);
    });

    socket.on('contact:removed', () => {
      void loadContacts().catch(() => undefined);
      void loadSummary().catch(() => undefined);
    });

    socket.on('session:revoked', () => {
      // Admin password changes and user recycle-bin moves invalidate sessions.
      void logout();
    });

    socket.on('message:delivered', (payload: { id: string }) => {
      setMessages((current) =>
        current.map((message) =>
          message.id === payload.id
            ? { ...message, deliveredAt: message.deliveredAt || new Date().toISOString() }
            : message
        )
      );
    });

    socket.on('message:read', (payload: { id: string; readAt: string }) => {
      setMessages((current) =>
        current.map((message) =>
          message.id === payload.id ? { ...message, readAt: payload.readAt } : message
        )
      );
    });

    socket.on('message:deleted', (payload: { id: string }) => {
      setMessages((current) => current.filter((message) => message.id !== payload.id));
    });

    socket.on('message:hidden', (payload: { ids?: string[]; all?: boolean }) => {
      if (payload?.all) {
        setMessages([]);
        messagesRef.current = [];
        setHasMoreMessages(false);
        hasMoreMessagesRef.current = false;
        return;
      }
      const ids = payload?.ids ?? [];
      if (!ids.length) return;
      const hidden = new Set(ids);
      setMessages((current) => current.filter((message) => !hidden.has(message.id)));
    });

    socket.on('chat:typing', (payload: { userId?: string; typing?: boolean }) => {
      const current = userRef.current;
      if (!current || !payload?.userId || payload.userId === current.id) return;
      if (
        current.role === 'HOST' &&
        activePeerRef.current &&
        payload.userId !== activePeerRef.current
      ) {
        return;
      }
      setPeerTyping(Boolean(payload.typing));
      if (peerTypingClearRef.current) clearTimeout(peerTypingClearRef.current);
      if (payload.typing) {
        peerTypingClearRef.current = setTimeout(() => setPeerTyping(false), 4000);
      }
    });

    socket.on('game:message:new', (message: GameMessage) => {
      const current = userRef.current;
      if (
        current?.role === 'HOST' &&
        activePeerRef.current &&
        message.senderId !== current.id &&
        message.senderId !== activePeerRef.current
      ) {
        void loadInbox().catch(() => undefined);
        return;
      }
      setGameMessages((currentMessages) =>
        currentMessages.some((item) => item.id === message.id)
          ? currentMessages
          : [...currentMessages, message]
      );
      if (current && message.senderId !== current.id) {
        if (screenRef.current === 'INBOX') {
          void api(`/chat/inbox/${message.id}/read`, { method: 'POST' }).catch(() => undefined);
        } else {
          setInboxUnread((value) => value + 1);
        }
      }
    });

    socket.on('game:messages:cleared', () => {
      void loadInbox().catch(() => undefined);
      showNotice('Game Chat messages were cleared.');
    });

    socket.on(
      'notification:butterfly',
      (payload: { id: string; title?: string; body?: string; displayText?: string }) => {
        addButterfly(String(payload.id));
        playNotificationSound();
        showBrowserNotification({
          title: payload?.title,
          body: payload?.body || payload?.displayText
        });
      }
    );

    // Copy updates are separate from the global on/off switch so editing text
    // never tells everyone that notifications were re-enabled.
    socket.on(
      'notification:copy',
      (payload: {
        notificationTexts?: Record<string, string>;
        callAcceptText?: string;
        callRejectText?: string;
      }) => {
        const patch: Partial<Preferences> = {};
        if (payload?.notificationTexts) {
          patch.notificationTexts = payload.notificationTexts;
        }
        if (payload?.callAcceptText) patch.callAcceptText = payload.callAcceptText;
        if (payload?.callRejectText) patch.callRejectText = payload.callRejectText;
        if (!Object.keys(patch).length) return;
        setPrefs((current) => ({ ...current, ...patch }));
        prefsRef.current = { ...prefsRef.current, ...patch };
        // Refresh stored rows so the bell and Admin feed use the new copy too.
        void loadNotifications().catch(() => undefined);
      }
    );

    socket.on('notification:new', () => {
      void loadNotifications().catch(() => undefined);
    });
    socket.on('notification:cleared', () => {
      setNotifications([]);
      setActivityUnread(0);
    });

    socket.on('notification:count', (payload: { count?: number }) => {
      // This count includes message notifications, so it cannot be used as the
      // activity badge. Only a cleared count is safe to apply here.
      if (payload?.count === 0) setActivityUnread(0);
    });

    socket.on('notification:access', (payload: {
      chatNotifications?: boolean;
      adminPushNotifications?: boolean;
      adminButterflyNotifications?: boolean;
      adminSoundNotifications?: boolean;
    }) => {
      const allowed = payload?.chatNotifications !== false;
      const patch = {
        chatNotifications: allowed,
        adminPushNotifications: payload?.adminPushNotifications ?? allowed,
        adminButterflyNotifications: payload?.adminButterflyNotifications ?? allowed,
        adminSoundNotifications: payload?.adminSoundNotifications ?? allowed
      };
      setPrefs((current) => ({ ...current, ...patch }));
      prefsRef.current = { ...prefsRef.current, ...patch };
      if (!allowed) {
        // Delivery is blocked on the server and in every notification helper.
        // Keep the browser subscription so re-enabling works immediately.
        showNotice('Chat notifications were disabled by the Host.');
      } else {
        showNotice('Chat notifications were granted by the Host. You can enable them in Settings.');
      }
    });

    socket.on(
      'notification:preferences',
      (patch: Partial<Preferences>) => {
        setPrefs((current) => ({ ...current, ...patch }));
        prefsRef.current = { ...prefsRef.current, ...patch };
      }
    );

    socket.on('notification:global', (payload: { enabled?: boolean }) => {
      const enabled = payload?.enabled !== false;
      setPrefs((current) => ({ ...current, notificationsAvailable: enabled }));
      prefsRef.current = { ...prefsRef.current, notificationsAvailable: enabled };
      showNotice(
        enabled
          ? 'Notifications are available again. You can enable them in Settings.'
          : 'Notifications were disabled by the Host for all accounts.'
      );
    });

    socket.on(
      'media:upload-limit',
      (payload: { maxUploadMb?: number; maxUploadBytes?: number }) => {
        const mb = Number(payload?.maxUploadMb);
        const bytes = Number(payload?.maxUploadBytes);
        if (!Number.isFinite(mb) || !Number.isFinite(bytes) || mb < 0 || bytes < 0) return;
        // 0 means Unlimited and must be accepted, not ignored.
        setUploadLimit({ mb, bytes });
        showNotice(`Upload limit updated to ${formatUploadLimitFromMb(mb)}.`);
      }
    );

    socket.on('study:updated', () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('study:updated'));
      }
    });

    socket.on('presence:list', (payload: { onlineUserIds: string[] }) => {
      const current = userRef.current;
      const peerId = activePeerRef.current;
      setOtherOnline(
        peerId
          ? payload.onlineUserIds.includes(peerId)
          : payload.onlineUserIds.some((id) => (current ? id !== current.id : true))
      );
      void loadContacts().catch(() => undefined);
    });

    socket.on(
      'presence:update',
      (payload: { userId: string; online: boolean; lastSeenAt?: string | null }) => {
        const current = userRef.current;
        const peerId = activePeerRef.current;
        const isPeer = peerId
          ? payload.userId === peerId
          : Boolean(current && payload.userId !== current.id);
        if (isPeer) {
          setOtherOnline(payload.online);
          if (!payload.online) {
            setPeerLastSeenAt(payload.lastSeenAt ?? new Date().toISOString());
          }
        }
        void loadContacts().catch(() => undefined);
      }
    );

    socket.on('permission:new', () => {
      void loadPermissions().catch(() => undefined);
      void loadNotifications().catch(() => undefined);
    });
    socket.on('permission:updated', () => {
      void loadPermissions().catch(() => undefined);
      void loadNotifications().catch(() => undefined);
    });
    socket.on('permission:status', (rows: Permission[]) => setPermissions(rows));

    socket.on('chat:state', (payload: any) => {
      if (payload?.status) setConversationStatus(payload.status);
      if (payload?.error) showError(payload.error);
    });
    socket.on('chat:deleted', () => {
      setMessages([]);
      messagesRef.current = [];
      setHasMoreMessages(false);
      hasMoreMessagesRef.current = false;
      setConversationStatus('DELETED');
      showNotice('The conversation history was permanently deleted by Host.');
    });
    socket.on('chat:restore:success', () => {
      if (userRef.current) {
        userRef.current = { ...userRef.current, chatUnlocked: true };
        setUser(userRef.current);
      }
      setConversationStatus('ACTIVE');
      void loadMessages().catch(() => undefined);
    });
    socket.on('chat:restore:failed', (payload: any) =>
      showError(payload?.error || 'Previous conversation is no longer available.')
    );

    socket.on('game:activity', () => void loadNotifications().catch(() => undefined));

    socket.on('call:settings', (settings: CallSettings) => {
      if (!settings) return;
      setCallSettings(settings);
      callSettingsRef.current = settings;
    });

    socket.on('call:incoming', (payload: IncomingCall) => {
      const nextType: CallType = payload.callType === 'VIDEO' ? 'VIDEO' : 'AUDIO';
      callIdRef.current = payload.callId;
      callTypeRef.current = nextType;
      setCallType(nextType);
      setIncomingCall({ ...payload, callType: nextType });
      setCallState('RINGING');
      void loadNotifications().catch(() => undefined);
    });

    socket.on(
      'call:created',
      async (payload: { callId: string; startedAt?: string; callType?: CallType }) => {
        const nextType: CallType = payload.callType === 'VIDEO' ? 'VIDEO' : callTypeRef.current;
        callIdRef.current = payload.callId;
        setCallId(payload.callId);
        callTypeRef.current = nextType;
        setCallType(nextType);
        lastOfferAtRef.current = 0;
        const startedAt = payload.startedAt ? new Date(payload.startedAt).getTime() : Date.now();
        setCallStartedAt(Number.isFinite(startedAt) ? startedAt : Date.now());
        setCallState('CONNECTING');
        await sendOffer(false);
      }
    );

    socket.on('call:accepted', (payload?: { callType?: CallType }) => {
      if (!callIdRef.current) return;
      if (payload?.callType === 'VIDEO' || payload?.callType === 'AUDIO') {
        callTypeRef.current = payload.callType;
        setCallType(payload.callType);
      }
      if (pcRef.current?.connectionState === 'connected') {
        setCallState('ACTIVE');
      } else {
        setCallState((current) => (current === 'RECONNECTING' ? current : 'CONNECTING'));
      }
      // Whichever side has not sent an offer yet starts negotiation. Perfect
      // negotiation handles the case where both sides send one.
      if (!lastOfferAtRef.current) void sendOffer(false);
    });
    socket.on('call:peer-rejoined', (payload: { callId?: string }) => {
      if (payload?.callId) {
        callIdRef.current = payload.callId;
        setCallId(payload.callId);
      }
      if (!callIdRef.current) return;
      reconnectAttemptsRef.current = 0;
      setCallReconnectAttempt(0);
      // The peer is back on signalling. If our media path is still healthy,
      // leave it alone; otherwise either side may drive ICE recovery.
      if (pcRef.current?.connectionState !== 'connected') {
        setCallState((current) => (current === 'IDLE' ? current : 'RECONNECTING'));
        attemptIceRestartRef.current();
      }
    });
    socket.on('call:status', (payload: any) => {
      if (payload?.callId) {
        callIdRef.current = payload.callId;
        setCallId(payload.callId);
      }
      if (payload?.callType === 'VIDEO' || payload?.callType === 'AUDIO') {
        callTypeRef.current = payload.callType;
        setCallType(payload.callType);
      }
      if (payload?.startedAt) {
        const startedAt = new Date(payload.startedAt).getTime();
        if (Number.isFinite(startedAt)) setCallStartedAt((current) => current ?? startedAt);
      }
      if (payload?.status === 'ACTIVE') {
        if (!pcRef.current || !localStreamRef.current) {
          // After a refresh the server still knows the call but this tab has no
          // peer. Re-acquire the microphone/camera and resume rather than showing a
          // fake ACTIVE screen with no media.
          if (callIdRef.current) {
            setCallState('RECONNECTING');
            void resumeCall();
          }
        } else if (pcRef.current.connectionState === 'connected') {
          setCallState('ACTIVE');
        } else {
          setCallState((current) =>
            current === 'RECONNECTING' ? 'RECONNECTING' : 'CONNECTING'
          );
        }
      } else if (payload?.status === 'RINGING') {
        setCallState((current) => (current === 'RECONNECTING' ? 'CONNECTING' : current));
      } else if (payload?.status === 'ENDED' || payload?.status === 'DECLINED') closeLocalCall();
    });
    /**
     * Authoritative media state for both participants. Applying it restores
     * every mic/speaker/video choice after a reconnect or refresh, so nothing
     * loses its mode silently.
     */
    socket.on(
      'call:mic-state',
      (payload: {
        callType?: CallType;
        participants?: Array<{
          userId: string;
          micOn: boolean;
          selfMuted: boolean;
          mutedByPeer: boolean;
          speakerOn: boolean;
          videoOn?: boolean;
        }>;
      }) => {
        if (payload?.callType === 'VIDEO' || payload?.callType === 'AUDIO') {
          callTypeRef.current = payload.callType;
          setCallType(payload.callType);
        }
        const me = userRef.current?.id;
        if (!me || !payload?.participants) return;
        for (const entry of payload.participants) {
          if (entry.userId === me) {
            localStreamRef.current?.getAudioTracks().forEach((track) => {
              track.enabled = entry.micOn;
            });
            micOnRef.current = entry.micOn;
            setMicOn(entry.micOn);
            setMicMutedByPeer(Boolean(entry.mutedByPeer));
            callMutedRef.current = !entry.speakerOn;
            setCallMuted(!entry.speakerOn);
            if (typeof entry.videoOn === 'boolean') {
              localVideoOnRef.current = entry.videoOn;
              setLocalVideoOn(entry.videoOn);
              syncVideoTrackRef.current(entry.videoOn);
            }
          } else {
            setRemoteMicOn(entry.micOn);
            setRemotePermissionOn(!entry.mutedByPeer);
            setRemoteSpeakerOn(entry.speakerOn);
            if (typeof entry.videoOn === 'boolean') {
              setRemoteVideoOn(entry.videoOn);
            }
          }
        }
      }
    );
    socket.on('call:mic-locked', () => {
      showNotice('The other participant muted your mic. Send a request to restore it.');
    });
    socket.on('call:mic-request', () => setIncomingMicRequest(true));
    socket.on('call:mic-request:result', (payload: { accepted?: boolean }) => {
      showNotice(
        payload?.accepted
          ? 'Audio is allowed again.'
          : 'The other participant did not accept.'
      );
    });
    socket.on('call:peer-offline', () => {
      if (!callIdRef.current) return;
      // The peer's signalling socket dropped, but the P2P audio path may still
      // be alive. Only show Reconnecting when media is actually down. The
      // server re-sends the authoritative mic/speaker state on rejoin.
      if (pcRef.current?.connectionState !== 'connected') {
        setCallState((current) => (current === 'IDLE' ? current : 'RECONNECTING'));
      }
    });
    socket.on('call:ended', () => {
      closeLocalCall();
    });
    socket.on('call:participant-left', () => undefined);
    socket.on('call:left', () => closeLocalCall());
    socket.on('call:error', (payload: any) => {
      showError(payload?.error || 'Call could not be started.');
      if (callStateRef.current === 'CONNECTING' && !callIdRef.current) closeLocalCall();
    });
    socket.on('call:signal', (payload: any) => void handleSignal(payload));

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [
    user?.id,
    addButterfly,
    closeLocalCall,
    handleSignal,
    loadContacts,
    loadMessages,
    loadNotifications,
    loadPermissions,
    loadSummary,
    lockChatSession,
    logout,
    playNotificationSound,
    resumeCall,
    selectPeer,
    sendOffer,
    setScreen,
    showBrowserNotification,
    showError,
    showNotice
  ]);

  /**
   * Privacy and lifecycle guard.
   *
   * An ACTIVE audio session is never torn down by a tab hide, screen lock, app
   * switch or socket drop. Only private chat content is forgotten, and Chat is
   * moved to Study so returning to the app never exposes messages. WebRTC and
   * the remote audio element keep running in the background. When the page is
   * restored, playback is re-armed and the reconnect watchdog resumes any
   * dropped media path.
   */
  useEffect(() => {
    if (!user) return;

    const callRunning = () =>
      Boolean(callIdRef.current) &&
      (callStateRef.current === 'ACTIVE' ||
        callStateRef.current === 'CONNECTING' ||
        callStateRef.current === 'RECONNECTING' ||
        callStateRef.current === 'RINGING');

    const hidePrivateContent = () => {
      lockChatSession();
      // Study is not promo-gated and still hosts the in-call controls.
      if (screenRef.current === 'CHAT') setScreen('STUDY');
    };

    const closeForPrivacy = (force = false) => {
      if (callRunning()) {
        // Background call: keep session running and enforce Host-managed
        // leave-Chrome rules (e.g. Guest mic stays live if configured, while
        // Host audio mutes for Guest according to guestMuteHostPolicy).
        hidePrivateContent();
        applyLeaveChromePolicyRef.current();
        return;
      }
      const privateSurface =
        screenRef.current === 'CHAT' ||
        screenRef.current === 'STUDY' ||
        chatUnlockedRef.current;
      if (!force && !privateSurface) return;

      pauseAudioForPrivacy();
      lockChatSession();
      setScreen('HOME');
      void api('/chat/screen', {
        method: 'POST',
        body: JSON.stringify({ screen: 'HOME' })
      }).catch(() => undefined);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (!callIdRef.current) return;
        // Some mobile browsers pause media playback when the tab is hidden.
        playRemoteAudio();
        void resumeSessionIfNeeded();
        return;
      }
      // Opening the native file picker, camera or a permission sheet hides the
      // tab. That is not the user locking their screen.
      if (mediaRequestPendingRef.current || mediaInteractionActive()) return;
      closeForPrivacy();
    };
    const onPageHide = () => {
      if (mediaInteractionActive()) return;
      // pagehide also fires when a page enters the back/forward cache. Keep an
      // active call audio session intact; a real unload is handled by the
      // server's disconnect path, which preserves the call for rejoin.
      if (callRunning()) {
        hidePrivateContent();
        applyLeaveChromePolicyRef.current();
        return;
      }
      closeForPrivacy(true);
    };
    const onPageShow = () => {
      if (!callIdRef.current) return;
      playRemoteAudio();
      void resumeSessionIfNeeded();
    };
    const onOnline = () => {
      if (!callIdRef.current) return;
      lastIceRestartAtRef.current = 0;
      if (socketRef.current?.connected) {
        const networkDropped = disconnectedByNetworkRef.current;
        disconnectedByNetworkRef.current = false;
        socketRef.current.emit('call:rejoin', {
          callId: callIdRef.current,
          ...(networkDropped ? { networkDropped: true } : {})
        });
      }
      void resumeSessionIfNeeded();
    };
    const onOffline = () => {
      if (!callIdRef.current) return;
      disconnectedByNetworkRef.current = true;
      setCallState((current) => (current === 'IDLE' ? current : 'RECONNECTING'));
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [
    user?.id,
    lockChatSession,
    pauseAudioForPrivacy,
    playRemoteAudio,
    resumeSessionIfNeeded,
    setScreen
  ]);

  useEffect(() => {
    if (!user) return;
    const interval = setInterval(() => {
      void loadSummary().catch(() => undefined);
    }, 60_000);
    return () => clearInterval(interval);
  }, [user?.id, loadSummary]);

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  const sendMessage = useCallback(
    (
      content: string,
      destination: MessageDestination = 'CHAT',
      attachment?: { id: string } | null,
      replyToId?: string | null
    ) => {
      const value = content.trim();
      if (!value && !attachment) return false;
      if (destination === 'CHAT' && !chatUnlockedRef.current) {
        // Never reveal the code gate: fall back to the game thread.
        destination = 'GAME';
      }
      const socket = socketRef.current;
      if (!socket?.connected) {
        showError('Live connection is not ready. Your message was not sent.');
        return false;
      }
      socket.emit('message:send', {
        content: value,
        destination,
        attachment: attachment ?? null,
        replyToId: replyToId ?? null
      });
      return true;
    },
    [navigate, showError]
  );

  /**
   * Uploads any attachment (image, video, voice note or document) and then
   * sends it as a private chat message.
   */
  const sendMedia = useCallback(
    async (
      file: File,
      replyToId?: string | null,
      onProgress?: (percent: number) => void,
      content = '',
      signal?: AbortSignal,
      options?: {
        /** Resume an existing chunked session instead of starting a new one. */
        uploadId?: string;
        onSnapshot?: (snapshot: UploadSnapshot) => void;
      }
    ) => {
      // The server is the single authority for the optional Host cap. Keeping
      // the check there avoids a stale client value blocking an upload that
      // the server would accept (0 means Unlimited).
      if (!chatUnlockedRef.current) {
        showError('Attachment could not be sent.');
        return false;
      }

      try {
        // Chunked + resumable: the file is never buffered as one giant request.
        const media = await uploadMediaResumable(file, {
          uploadId: options?.uploadId,
          signal,
          onProgress,
          onSnapshot: options?.onSnapshot
        });

        if (signal?.aborted) return false;

        const socket = socketRef.current;
        if (socket?.connected) {
          socket.emit('message:send', {
            content: content.trim(),
            destination: 'CHAT',
            attachment: { id: media.id },
            replyToId: replyToId ?? null
          });
          return true;
        }

        // Socket briefly unavailable: deliver through the REST endpoint so the
        // upload is not wasted and the message still reaches both accounts.
        const created = await api<Message>('/chat/messages', {
          method: 'POST',
          body: JSON.stringify({
            content: content.trim(),
            destination: 'CHAT',
            attachmentId: media.id,
            replyToId: replyToId ?? null
          })
        });
        setMessages((current) =>
          current.some((message) => message.id === created.id)
            ? current
            : [...current, created]
        );
        return true;
      } catch (cause) {
        // A user-initiated cancel is not an error worth a toast.
        if (signal?.aborted) return false;
        showError(cause instanceof Error ? cause.message : 'Attachment could not be sent');
        return false;
      }
    },
    [showError]
  );

  /** Explicitly removes an in-progress chunked session (cancel/remove tray). */
  const cancelMediaUpload = useCallback(async (uploadId?: string, file?: File) => {
    if (!uploadId && !file) return;
    await cancelChunkedUpload(uploadId || (file as File), file).catch(() => undefined);
  }, []);

  /** Edits one of this account's own messages within the 5 minute window. */
  const editMessage = useCallback(
    async (id: string, content: string) => {
      const updated = await api<Message>(`/chat/messages/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ content })
      });
      setMessages((current) =>
        current.map((message) => (message.id === id ? { ...message, ...updated } : message))
      );
      return updated;
    },
    []
  );

  const unlockWithPromo = useCallback(
    async (code: string) => {
      await api('/chat/promo/validate', {
        method: 'POST',
        body: JSON.stringify({ code })
      });
      if (userRef.current) {
        userRef.current = { ...userRef.current, chatUnlocked: true };
        setUser(userRef.current);
      }
      // Memory-only grant. A refresh wipes this, so the code is required again.
      unlockChatSession();
      await loadMessages();
      setConversationStatus('ACTIVE');
      navigate('CHAT');
    },
    [loadMessages, navigate, unlockChatSession]
  );

  const restoreChat = useCallback(
    async (command: string) => {
      if (!chatUnlockedRef.current) {
        navigate('PROMO');
        return;
      }
      await api('/chat/restore', {
        method: 'POST',
        body: JSON.stringify({ command })
      });
      if (userRef.current) {
        userRef.current = { ...userRef.current, chatUnlocked: true };
        setUser(userRef.current);
      }
      setConversationStatus('ACTIVE');
      await loadMessages();
      navigate('CHAT');
    },
    [loadMessages, navigate]
  );

  const deleteMessage = useCallback(
    async (id: string, scope: 'ME' | 'EVERYONE' = 'ME') => {
      await api(`/chat/messages/${id}?scope=${scope}`, { method: 'DELETE' });
      setMessages((current) => current.filter((message) => message.id !== id));
    },
    []
  );

  const deleteMessages = useCallback(
    async (
      ids: string[],
      options: {
        scope?: 'ME' | 'EVERYONE';
        senderScope?: 'MINE' | 'THEIRS' | 'ALL';
        from?: string;
        to?: string;
      } = {}
    ) => {
      if (!ids.length && !options.from && !options.to) return 0;
      const result = await api<{ count: number }>('/chat/messages/delete', {
        method: 'POST',
        body: JSON.stringify({
          ids: ids.length ? ids : undefined,
          scope: options.scope ?? 'ME',
          senderScope: options.senderScope,
          from: options.from,
          to: options.to
        })
      });
      if (ids.length) {
        const hidden = new Set(ids);
        setMessages((current) => current.filter((message) => !hidden.has(message.id)));
      } else {
        await loadMessages();
      }
      return result.count;
    },
    [loadMessages]
  );

  /** Clears this account's view only; the other participant keeps their copy. */
  const deleteAllForMe = useCallback(async () => {
    const result = await api<{ count: number }>('/chat/messages/hide-all', {
      method: 'POST'
    });
    setMessages([]);
    messagesRef.current = [];
    setHasMoreMessages(false);
    hasMoreMessagesRef.current = false;
    return result.count;
  }, []);

  const deleteConversation = useCallback(
    async (params: {
      scope: 'ME' | 'BOTH_SIDES';
      senderScope: 'MINE' | 'THEIRS' | 'ALL';
      conversationId?: string;
      peerId?: string;
      from?: string;
      to?: string;
      hideFromList?: boolean;
    }) => {
      const result = await api<{ ok: boolean; count: number; ids: string[] }>(
        '/chat/messages/delete-conversation',
        {
          method: 'POST',
          body: JSON.stringify(params)
        }
      );
      if (params.scope === 'ME' || params.scope === 'BOTH_SIDES') {
        // Refresh so the view reflects hides for this account; if both sides
        // were deleted, other side will update via socket event.
        if (params.hideFromList && userRef.current?.role === 'HOST') {
          const remaining = await loadContacts();
          await loadSummary();
          if (activePeerRef.current === params.peerId) {
            const nextId = remaining.find((contact) => contact.id !== params.peerId)?.id || '';
            if (nextId) await selectPeer(nextId);
            else {
              setActivePeerId('');
              await loadMessages();
            }
          } else {
            await loadMessages();
          }
        } else {
          await loadMessages();
        }
      }
      return result.count;
    },
    [loadContacts, loadMessages, loadSummary, selectPeer]
  );

  /** Host-only: hide a chat from the contact list without deleting messages. */
  const removeChatFromList = useCallback(
    async (peerId: string) => {
      await api(`/chat/contacts/${peerId}/remove`, { method: 'POST' });
      const remaining = await loadContacts();
      await loadSummary();
      if (activePeerRef.current === peerId) {
        const nextId = remaining.find((contact) => contact.id !== peerId)?.id || '';
        if (nextId) await selectPeer(nextId);
        else setActivePeerId('');
        await loadMessages();
      }
    },
    [loadContacts, loadMessages, loadSummary, selectPeer]
  );

  const archiveChat = useCallback(async () => {
    await api('/chat/archive', { method: 'POST' });
    setConversationStatus('ARCHIVED');
  }, []);

  const deleteHistory = useCallback(async () => {
    const result = await api<{ count: number }>('/chat/history', { method: 'DELETE' });
    setMessages([]);
    messagesRef.current = [];
    setHasMoreMessages(false);
    hasMoreMessagesRef.current = false;
    return result.count;
  }, []);

  /** Host-only: wipe activity records (notifications, calls, game sessions). */
  const clearActivity = useCallback(async () => {
    const result = await api<{ count: number }>('/chat/admin/activity/clear', {
      method: 'POST'
    });
    setNotifications([]);
    setActivityUnread(0);
    return result.count;
  }, []);

  /** Host-only: wipe every audit log entry. */
  const clearAudit = useCallback(async () => {
    const result = await api<{ count: number }>('/chat/admin/audit/clear', {
      method: 'POST'
    });
    return result.count;
  }, []);

  const startGame = useCallback(
    (slug: string) => {
      if (!userRef.current) {
        setAuthOpen(true);
        return;
      }
      setActiveGame(slug);
      setScreen('GAME');
      setMenuOpen(false);
      socketRef.current?.emit('game:start', { slug });
      void api('/chat/screen', {
        method: 'POST',
        body: JSON.stringify({ screen: 'GAME' })
      }).catch(() => undefined);
    },
    [setScreen]
  );

  const updateGameScore = useCallback((score: number) => {
    socketRef.current?.emit('game:score:update', { score });
  }, []);

  const endGame = useCallback(
    (score: number) => {
      socketRef.current?.emit('game:end', { score });
      setActiveGame(null);
      navigate('GAMES');
    },
    [navigate]
  );

  const requestPermission = useCallback(
    async (
      name: 'REMOTE_MIC_CONTROL' | 'SHARED_GAME_ACTIVITY' | 'CALL_CONTROLS',
      description: string,
      requestedBySelf = true
    ) => {
      await api('/chat/permissions', {
        method: 'POST',
        body: JSON.stringify({ name, description, requestedBySelf })
      });
      await loadPermissions();
      showNotice(
        requestedBySelf
          ? 'Permission request sent. The other participant can approve or reject it.'
          : 'Consent recorded. You can revoke it at any time.'
      );
    },
    [loadPermissions, showNotice]
  );

  const permissionAction = useCallback(
    async (id: string, action: 'approve' | 'reject' | 'revoke') => {
      await api(`/chat/permissions/${id}/${action}`, { method: 'POST' });
      await loadPermissions();
      socketRef.current?.emit('permission:changed');
    },
    [loadPermissions]
  );

  const markNotificationsRead = useCallback(async () => {
    await api('/chat/notifications/read', { method: 'POST' });
    setNotifications((current) =>
      current.map((notification) => ({ ...notification, readAt: new Date().toISOString() }))
    );
    setActivityUnread(0);
  }, []);

  const markInboxRead = useCallback(async () => {
    await api('/chat/inbox/read', { method: 'POST' });
    setGameMessages((current) =>
      current.map((message) => ({ ...message, readAt: message.readAt || new Date().toISOString() }))
    );
    setInboxUnread(0);
  }, []);

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    return api<{ ok: boolean; message: string }>('/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword })
    });
  }, []);

  const dismissError = useCallback(() => setError(''), []);
  const dismissNotice = useCallback(() => setNotice(''), []);

  const totalNotifications = useMemo(
    () => unread + inboxUnread + activityUnread,
    [unread, inboxUnread, activityUnread]
  );

  /**
   * Number of people who have sent an unanswered message. Home shows this as a
   * passive badge only; it is intentionally not a link.
   */
  const notifiedPeople = useMemo(() => {
    if (!user) return 0;
    if (user.role === 'HOST') {
      const senders = contacts.filter((contact) => contact.unread > 0).length;
      return senders;
    }
    return unread > 0 || inboxUnread > 0 ? 1 : 0;
  }, [contacts, inboxUnread, unread, user]);

  return {
    user,
    booting,
    screen,
    menuOpen,
    setMenuOpen,
    messages,
    gameMessages,
    notifications,
    permissions,
    unread,
    inboxUnread,
    activityUnread,
    totalNotifications,
    contacts,
    activePeerId,
    peerLastSeenAt,
    notifiedPeople,
    authOpen,
    openAuth,
    closeAuth,
    selectPeer,
    loadContacts,
    otherOnline,
    peerTyping,
    notifyTyping,
    butterflies,
    prefs,
    conversationStatus,
    activeGame,
    error,
    notice,
    incomingCall,
    callState,
    callId,
    callType,
    callSettings,
    localVideoOn,
    remoteVideoOn,
    cameraFacing,
    localStreamRef,
    remoteStreamRef,
    localStreamVersion,
    remoteStreamVersion,
    micOn,
    micMutedByPeer,
    remoteMicOn,
    remotePermissionOn,
    remoteSpeakerOn,
    callMuted,
    audioOutput,
    setAudioOutput,
    bluetoothAvailable,
    refreshAudioOutputs,
    setMySpeaker,
    setPeerMic,
    togglePeerMic,
    resumeListening,
    toggleHostAudio,
    incomingMicRequest,
    requestHostAudioPermission,
    acceptMicRequest,
    declineMicRequest,
    resumeSessionIfNeeded,
    callHidden,
    callSeconds,
    callStartedAt,
    callReconnectAttempt,
    guestMicConsent,
    chatSessionUnlocked,
    remoteAudioRef,
    setScreen,
    navigate,
    loginAccount,
    signupAccount,
    loginHost,
    logout,
    updatePreference,
    enableBrowserNotifications,
    disableBrowserNotifications,
    startCall,
    acceptCall,
    declineIncoming,
    hangup,
    guestDone,
    closePrivateChat,
    toggleMic,
    toggleVideo,
    switchCamera,
    hideCall,
    returnToCall,
    callAction,
    enterStudyMode,
    playRemoteAudio,
    setGuestMicConsent,
    setCallHidden,
    setCallMuted,
    remoteMic,
    sendMessage,
    sendMedia,
    cancelMediaUpload,
    editMessage,
    unlockWithPromo,
    restoreChat,
    deleteMessage,
    deleteMessages,
    deleteAllForMe,
    deleteConversation,
    removeChatFromList,
    clearActivity,
    clearAudit,
    archiveChat,
    deleteHistory,
    startGame,
    endGame,
    updateGameScore,
    requestPermission,
    permissionAction,
    markNotificationsRead,
    markInboxRead,
    changePassword,
    loadMessages,
    loadOlderMessages,
    hasMoreMessages,
    loadingOlder,
    loadInbox,
    loadPermissions,
    loadNotifications,
    loadSummary,
    refreshAll,
    dismissError,
    dismissNotice,
    setError: showError,
    setNotice: showNotice,
    dismissButterfly: (id: string) =>
      setButterflies((current) => current.filter((value) => value !== id))
  };
}

export type DuoApi = ReturnType<typeof useDuoApp>;

export const DuoContext = createContext<DuoApi | null>(null);

export function useDuo() {
  const context = useContext(DuoContext);
  if (!context) throw new Error('useDuo must be used inside DuoContext.Provider');
  return context;
}

export { ApiError };
