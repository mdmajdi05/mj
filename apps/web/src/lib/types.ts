export type Role = 'HOST' | 'GUEST';

export type User = {
  id: string;
  username: string;
  displayName?: string | null;
  role: Role;
  chatUnlocked: boolean;
  lastSeenAt?: string | null;
};

export type Contact = {
  id: string;
  username: string;
  displayName?: string | null;
  role: Role;
  online: boolean;
  lastSeenAt?: string | null;
  unread: number;
  lastMessageAt?: string | null;
};

export type Screen =
  | 'HOME'
  | 'CHAT'
  | 'STUDY'
  | 'GAMES'
  | 'GAME'
  | 'INBOX'
  | 'PROMO'
  | 'RESTORE'
  | 'SETTINGS'
  | 'ADMIN';

export type MessageDestination = 'CHAT' | 'GAME';

export type AudioOutput = 'EARPIECE' | 'SPEAKER' | 'BLUETOOTH';

export type Message = {
  id: string;
  content: string;
  senderId: string;
  createdAt: string;
  readAt?: string | null;
  deliveredAt?: string | null;
  editedAt?: string | null;
  /** Locally generated id used to dedupe retries of the offline outbox. */
  clientId?: string | null;
  /** Local-only: still waiting to reach the server (not part of the API row). */
  pending?: boolean;
  /** Local-only: every automatic retry failed; the user may retry manually. */
  failed?: boolean;
  destination: MessageDestination;
  attachmentId?: string | null;
  attachmentKind?: string | null;
  attachmentMime?: string | null;
  attachmentName?: string | null;
  attachmentSize?: number | null;
  replyToId?: string | null;
  replyTo?: {
    id: string;
    content: string;
    senderId: string;
    attachmentKind?: string | null;
    attachmentName?: string | null;
  } | null;
  sender?: { username: string; role: Role; displayName?: string | null };
};

export type GameMessage = Message;

export type MessageCursor = {
  createdAt: string;
  id: string;
};

export type MessagesPage = {
  messages: Message[];
  hasMore: boolean;
  nextCursor: MessageCursor | null;
};

export type Notification = {
  id: string;
  eventType: string;
  /** Host-written copy resolved by the server, when available. */
  displayText?: string;
  payload?: Record<string, unknown>;
  createdAt: string;
  readAt?: string | null;
  actor?: { username: string; role: Role } | null;
};

export type PermissionStatus = 'REQUESTED' | 'GRANTED' | 'REJECTED' | 'REVOKED';

export type Permission = {
  id: string;
  name: string;
  description: string;
  status: PermissionStatus;
  requestedBy: string;
  grantedBy?: string | null;
  createdAt: string;
  grantedAt?: string | null;
  rejectedAt?: string | null;
  revokedAt?: string | null;
  requester?: { username: string; role: Role };
  grantor?: { username: string; role: Role } | null;
};

export type Preferences = {
  butterfly: boolean;
  sound: boolean;
  browser: boolean;
  activitySharing: boolean;
  reducedMotion: boolean;
  defaultPeerMicOn: boolean;
  chatNotifications: boolean;
  /** Host-controlled global availability of the whole notification feature. */
  notificationsAvailable: boolean;
  /** True when the server has VAPID keys so background Web Push can work. */
  pushConfigured: boolean;
  /** Admin-controlled per-type grants for this account (Host decisions). */
  adminPushNotifications: boolean;
  adminButterflyNotifications: boolean;
  adminSoundNotifications: boolean;
  /** Host-written notification copy keyed by event type. */
  notificationTexts: Record<string, string>;
  /** Admin-controlled incoming call button labels. */
  callAcceptText: string;
  callRejectText: string;
};

export type StudySeedMessage = {
  id: string;
  role: 'USER' | 'ASSISTANT';
  text: string;
  sortOrder: number;
};

export type StudySeedReply = {
  id: string;
  keywords: string;
  answer: string;
  sortOrder: number;
};

export type CallType = 'AUDIO' | 'VIDEO';

export type GuestMuteHostPolicy = 'ON_LEAVE_CHAT' | 'ON_LEAVE_CHROME' | 'NEVER';

export type CallSettings = {
  hostAlwaysHearsGuest: boolean;
  guestMuteHostPolicy: GuestMuteHostPolicy;
  updatedAt?: string | null;
  updatedBy?: string | null;
};

export type CallParticipant = {
  id: string;
  userId: string;
  joinedAt?: string | null;
  leftAt?: string | null;
  selfMuted?: boolean;
  mutedByPeer?: boolean;
  speakerOn?: boolean;
  videoOn?: boolean;
  user?: { username: string; role: Role };
};

export type CallRecord = {
  id: string;
  callType?: CallType;
  status: 'RINGING' | 'ACTIVE' | 'ENDED' | 'DECLINED';
  startedAt: string;
  endedAt?: string | null;
  participants: CallParticipant[];
};

export type ConversationStatus = 'ACTIVE' | 'ARCHIVED' | 'DELETED' | 'NONE';

export type Summary = {
  status: ConversationStatus;
  conversationId: string | null;
  peerId?: string | null;
  peerLastSeenAt?: string | null;
  unreadMessages: number;
  unreadGameMessages: number;
  unreadNotifications: number;
  chatVisible: boolean;
  chatUnlocked: boolean;
  onlineUserIds: string[];
  contacts?: Contact[];
  activeCall: CallRecord | null;
  callSettings?: CallSettings;
};

export type IncomingCall = {
  callId: string;
  from: string;
  createdAt?: string;
  callType?: CallType;
};

export type CallState = 'IDLE' | 'RINGING' | 'CONNECTING' | 'ACTIVE' | 'RECONNECTING' | 'ENDED';

export type AdminConversation = {
  id: string;
  status: string;
  hostId: string | null;
  guestId: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  hostName: string;
  guestName: string;
};

export type AdminStats = {
  chatMessages: number;
  activeChatMessages: number;
  recycledChatMessages: number;
  hiddenChatMessages: number;
  globallyDeletedMessages: number;
  gameMessages: number;
  calls: number;
  activeCalls: number;
  conversations: number;
  users: number;
  deletedUsers: number;
  grantedPermissions: number;
  pendingPermissions: number;
  notifications: number;
  unreadNotifications: number;
  mediaFiles: number;
  mediaBytes: number;
  uploadLimitMb: number;
  generatedAt: string;
};

export type MediaSettingState = {
  /** 0 means unlimited. */
  maxUploadMb: number;
  /** 0 means unlimited. */
  maxUploadBytes: number;
  unlimited?: boolean;
  updatedAt?: string | null;
  updatedBy?: string | null;
};

export type AdminActivity = {
  notifications: Notification[];
  calls: CallRecord[];
  logs: Array<{
    id: string;
    actorId: string;
    action: string;
    targetId?: string | null;
    metadata?: Record<string, unknown> | null;
    createdAt: string;
  }>;
  permissions: Permission[];
  gameSessions: Array<{
    id: string;
    startedAt: string;
    endedAt?: string | null;
    score: number;
    game: { name: string; slug: string };
  }>;
  presence: string[];
};
