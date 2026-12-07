'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  Archive,
  BookOpen,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  Clock,
  Eye,
  ListChecks,
  MessageCircle,
  MoreVertical,
  Pencil,
  Reply,
  RotateCw,
  Trash2,
  X
} from 'lucide-react';
import { useDuo } from '@/hooks/useDuoApp';
import { formatDateTime, formatFileSize, formatLastSeen, formatTime } from '@/lib/utils';
import type { Message } from '@/lib/types';
import { Button, EmptyState, Modal } from '@/components/ui';
import { CallOrb, CallPanel } from '@/components/CallControls';
import { ChatComposer } from '@/components/ChatComposer';
import type { PendingAttachment } from '@/components/ChatComposer';
import { holdMediaInteraction } from '@/lib/mediaGuard';
import { prepareImageForUpload } from '@/lib/imageProcessing';
import { prepareVideoForUpload } from '@/lib/videoProcessing';
import {
  AudioBubble,
  DocumentBubble,
  MediaGrid,
  MediaLightbox,
  attachmentLabel
} from '@/components/ChatMedia';

type ConfirmAction =
  | { type: 'archive' }
  | { type: 'message'; ids: string[]; scope: 'ME' | 'EVERYONE' }
  | { type: 'bulk'; scope: 'ME' | 'EVERYONE' }
  | { type: 'mine' }
  | null;

type DeleteChatScope = 'ME' | 'BOTH_SIDES';

/** Same profile mark used by the Study Assistant header. */
const ASSISTANT_AVATAR = '✦';

type DisplayItem = {
  key: string;
  messages: Message[];
  media: boolean;
  /** Set only on the first item of a new calendar day. */
  dayLabel?: string;
};

type ActionMenu = {
  ids: string[];
  message: Message;
  editable: boolean;
  x: number;
  y: number;
} | null;

const EDIT_WINDOW = 5 * 60 * 1000;
/** How close to the bottom still counts as "reading the latest message". */
const NEAR_BOTTOM_PX = 48;
/** An explicit jump keeps correcting while late layout/media growth settles. */
const JUMP_PIN_FRAMES = 10;
const isMediaOnly = (message: Message) =>
  (message.attachmentKind === 'IMAGE' || message.attachmentKind === 'VIDEO') && !message.content;

/** Local calendar day key, so a divider never depends on the server timezone. */
function messageDayKey(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** WhatsApp-style label: Today, Yesterday, then a readable date. */
function messageDayLabel(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOfDay(today) - startOfDay(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  });
}

export function ChatScreen() {
  const duo = useDuo();
  const [draft, setDraft] = useState('');
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [deleteChatOpen, setDeleteChatOpen] = useState(false);
  const [deleteChatPeerId, setDeleteChatPeerId] = useState('');
  const [deleteChatScope, setDeleteChatScope] = useState<DeleteChatScope>('ME');
  const [deleteChatSenderScope, setDeleteChatSenderScope] = useState<'MINE' | 'THEIRS' | 'ALL'>(
    'ALL'
  );
  const [deleteChatFrom, setDeleteChatFrom] = useState('');
  const [deleteChatTo, setDeleteChatTo] = useState('');
  const [removeChatTarget, setRemoveChatTarget] = useState<{ id: string; name: string } | null>(
    null
  );
  const [toolsOpen, setToolsOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [mobileConversationOpen, setMobileConversationOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [actionMenu, setActionMenu] = useState<ActionMenu>(null);
  const [lightbox, setLightbox] = useState<{ items: Message[]; index: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [newCount, setNewCount] = useState(0);
  const [flashId, setFlashId] = useState('');
  // WhatsApp-style floating date: the day of the oldest row still on screen.
  const [stickyDay, setStickyDay] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const pinFrameRef = useRef<number | null>(null);
  const jumpFrameRef = useRef<number | null>(null);
  const jumpRunRef = useRef(0);
  const lastLengthRef = useRef(0);
  const lastMessageIdRef = useRef('');
  const loadedOnceRef = useRef(false);
  const olderScrollRef = useRef<{
    anchorId: string | null;
    anchorTop: number;
    height: number;
    scrollTop: number;
  } | null>(null);
  const wasLoadingOlderRef = useRef(false);
  const lastPeerIdRef = useRef<string>(duo.activePeerId);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!toolsOpen) return;
    const handler = (event: Event) => {
      if (toolsRef.current && !toolsRef.current.contains(event.target as Node)) {
        setToolsOpen(false);
      }
    };
    window.addEventListener('mousedown', handler);
    window.addEventListener('touchstart', handler);
    return () => {
      window.removeEventListener('mousedown', handler);
      window.removeEventListener('touchstart', handler);
    };
  }, [toolsOpen]);

  useEffect(() => {
    if (!actionMenu) return;
    const close = () => setActionMenu(null);
    window.addEventListener('scroll', close, true);
    return () => window.removeEventListener('scroll', close, true);
  }, [actionMenu]);

  const isHost = duo.user?.role === 'HOST';

  const chatMessages = useMemo(
    () => duo.messages.filter((message) => message.destination === 'CHAT'),
    [duo.messages]
  );

  const activeContact = useMemo(
    () => duo.contacts.find((contact) => contact.id === duo.activePeerId),
    [duo.contacts, duo.activePeerId]
  );

  const otherName = useMemo(() => {
    if (activeContact) return activeContact.displayName || activeContact.username;
    const fromMessage = chatMessages.find((message) => message.senderId !== duo.user?.id)?.sender;
    if (fromMessage) return fromMessage.displayName || fromMessage.username;
    return isHost ? 'Guest' : 'Host';
  }, [activeContact, chatMessages, duo.user?.id, isHost]);

  const peerLastSeen = activeContact?.lastSeenAt ?? duo.peerLastSeenAt;
  const peerOnline = activeContact ? activeContact.online : duo.otherOnline;

  /** Consecutive photos/videos from the same account form one smart grid. */
  const displayItems = useMemo(() => {
    const items: DisplayItem[] = [];
    let bucket: Message[] = [];
    let lastDay = '';
    const push = (item: DisplayItem) => {
      const key = messageDayKey(item.messages[0].createdAt);
      if (key && key !== lastDay) {
        item.dayLabel = messageDayLabel(item.messages[0].createdAt);
        lastDay = key;
      }
      items.push(item);
    };
    const flush = () => {
      if (!bucket.length) return;
      push({ key: bucket[0].id, messages: bucket, media: true });
      bucket = [];
    };
    for (const message of chatMessages) {
      if (isMediaOnly(message)) {
        const sameDay =
          bucket.length > 0 &&
          messageDayKey(bucket[0].createdAt) === messageDayKey(message.createdAt);
        if (bucket.length && sameDay && bucket[bucket.length - 1].senderId === message.senderId) {
          bucket.push(message);
        } else {
          flush();
          bucket = [message];
        }
      } else {
        flush();
        push({ key: message.id, messages: [message], media: false });
      }
    }
    flush();
    return items;
  }, [chatMessages]);

  useEffect(() => {
    // The feed may grow above the viewport (older page, restored media) without
    // a scroll event. Re-evaluate the floating day label after layout settles.
    const frame = requestAnimationFrame(() => updateStickyDay());
    return () => cancelAnimationFrame(frame);
  }, [displayItems, mobileConversationOpen]);

  useEffect(() => {
    // Coming back after a refresh or network drop: restore the audio session
    // quietly. Nothing is audible until the offer is explicitly unmuted.
    void duo.resumeSessionIfNeeded();
    const retry = window.setTimeout(() => void duo.resumeSessionIfNeeded(), 1500);
    return () => window.clearTimeout(retry);
  }, [duo.resumeSessionIfNeeded]);

  /**
   * The scroll container has a flex column of message rows. Scrolling to the
   * true bottom must be instant and repeatable: CSS smooth scrolling makes
   * `scrollTop = scrollHeight` animate, and that animation is aborted by every
   * new click or layout change. Force `auto`, set the position directly, then
   * correct again on later frames because fonts, lazy media, the composer and
   * the virtual keyboard can all change the geometry after React commits.
   *
   * `pinToBottomNow` performs one exact correction, `schedulePin` coalesces
   * follow-up corrections for layout changes, and `scrollToBottom` keeps
   * correcting for a short bounded number of frames so a repeated jump click
   * always finishes at the real newest message.
   */
  const pinToBottomNow = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const previous = element.style.scrollBehavior;
    element.style.scrollBehavior = 'auto';
    element.scrollTop = element.scrollHeight;
    // Reading scrollHeight forces layout so the assignment is applied before
    // the inline style is restored.
    void element.scrollHeight;
    element.style.scrollBehavior = previous;
    lastScrollTopRef.current = element.scrollTop;
    stickToBottomRef.current = true;
    const reached = element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
    if (atBottomRef.current !== reached) {
      atBottomRef.current = reached;
      setAtBottom(reached);
    }
    setNewCount(0);
  }, []);

  const schedulePin = useCallback(() => {
    if (!stickToBottomRef.current) return;
    if (pinFrameRef.current !== null) cancelAnimationFrame(pinFrameRef.current);
    pinFrameRef.current = requestAnimationFrame(() => {
      pinFrameRef.current = null;
      if (stickToBottomRef.current) pinToBottomNow();
    });
  }, [pinToBottomNow]);

  const scrollToBottom = useCallback(() => {
    stickToBottomRef.current = true;
    if (jumpFrameRef.current !== null) {
      cancelAnimationFrame(jumpFrameRef.current);
      jumpFrameRef.current = null;
    }
    const run = ++jumpRunRef.current;
    pinToBottomNow();
    let remaining = JUMP_PIN_FRAMES - 1;
    const step = () => {
      jumpFrameRef.current = null;
      // A genuine upward scroll releases the pin and stops the correction run.
      if (run !== jumpRunRef.current || !stickToBottomRef.current) return;
      pinToBottomNow();
      remaining -= 1;
      if (remaining > 0) jumpFrameRef.current = requestAnimationFrame(step);
    };
    if (remaining > 0) jumpFrameRef.current = requestAnimationFrame(step);
  }, [pinToBottomNow]);

  const lastMessageId = chatMessages.length
    ? chatMessages[chatMessages.length - 1].id
    : '';

  useLayoutEffect(() => {
    const length = chatMessages.length;
    const previousLength = lastLengthRef.current;
    const previousLastId = lastMessageIdRef.current;
    lastLengthRef.current = length;
    lastMessageIdRef.current = lastMessageId;

    if (!length) {
      loadedOnceRef.current = false;
      stickToBottomRef.current = true;
      return;
    }
    // Older history was prepended: keep the reader exactly where they were.
    // This check must run before the first-load branch, otherwise a prepend
    // after a peer reset would be mistaken for a fresh conversation and snap
    // the viewport back to the newest message.
    if (olderScrollRef.current) return;
    if (!loadedOnceRef.current) {
      loadedOnceRef.current = true;
      stickToBottomRef.current = true;
      scrollToBottom();
      return;
    }

    const changed = length !== previousLength || lastMessageId !== previousLastId;
    if (!changed) return;

    if (stickToBottomRef.current) {
      scrollToBottom();
    } else if (length > previousLength) {
      setNewCount((count) => count + (length - previousLength));
    }
  }, [
    chatMessages.length,
    lastMessageId,
    scrollToBottom
  ]);

  // A different conversation always starts pinned to its newest message, even
  // when both conversations happen to have the same number of messages. Skip
  // the mount run so the first-load branch above stays authoritative; resetting
  // `loadedOnceRef` on mount would make the next older-page prepend look like a
  // brand-new conversation.
  useLayoutEffect(() => {
    if (lastPeerIdRef.current === duo.activePeerId) return;
    lastPeerIdRef.current = duo.activePeerId;
    loadedOnceRef.current = false;
    lastLengthRef.current = 0;
    lastMessageIdRef.current = '';
    stickToBottomRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
    setNewCount(0);
    schedulePin();
  }, [duo.activePeerId, schedulePin]);

  useLayoutEffect(() => {
    const wasLoading = wasLoadingOlderRef.current;
    wasLoadingOlderRef.current = duo.loadingOlder;
    if (!wasLoading || duo.loadingOlder) return;

    const element = scrollRef.current;
    const snapshot = olderScrollRef.current;
    olderScrollRef.current = null;
    if (!element || !snapshot) return;
    if (stickToBottomRef.current) {
      // History was only auto-filled to make the viewport scrollable.
      pinToBottomNow();
      return;
    }

    // Preserve the viewport after the older page is inserted above it. Anchor
    // to the first visible message when possible: the browser may already have
    // applied scroll anchoring, and measuring the same row avoids compensating
    // twice. The height fallback covers a row that disappeared meanwhile.
    const previous = element.style.scrollBehavior;
    element.style.scrollBehavior = 'auto';
    const anchor = snapshot.anchorId ? document.getElementById(snapshot.anchorId) : null;
    if (anchor) {
      element.scrollTop += anchor.getBoundingClientRect().top - snapshot.anchorTop;
    } else {
      element.scrollTop = snapshot.scrollTop + (element.scrollHeight - snapshot.height);
    }
    void element.scrollHeight;
    element.style.scrollBehavior = previous;
    lastScrollTopRef.current = element.scrollTop;
  }, [duo.loadingOlder, pinToBottomNow]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (
      !element ||
      element.clientHeight === 0 ||
      !duo.hasMoreMessages ||
      duo.loadingOlder ||
      olderScrollRef.current
    ) {
      return;
    }
    // If the first page does not fill the viewport there is no scrollbar to
    // reach the top with, so fetch earlier pages until the screen is full.
    if (element.scrollHeight > element.clientHeight + 40) return;
    void duo.loadOlderMessages().catch(() => undefined);
  }, [chatMessages.length, duo.hasMoreMessages, duo.loadingOlder]);

  // Lazy media, date dividers, the typing row, the composer and the mobile
  // keyboard can all change the geometry after React commits. Observe both the
  // feed (content grows) and the scroll container itself (client height
  // changes, e.g. a host conversation becoming visible or the composer
  // growing), otherwise a shorter viewport can strand the reader above the
  // newest message even though the feed never resized.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const feed = feedRef.current;
    if (!element || !feed) return;

    const observer = new ResizeObserver(schedulePin);
    observer.observe(feed);
    observer.observe(element);

    const onMediaLoad = () => schedulePin();
    feed.addEventListener('load', onMediaLoad, true);
    feed.addEventListener('loadedmetadata', onMediaLoad, true);

    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', schedulePin);
    viewport?.addEventListener('scroll', schedulePin);
    window.addEventListener('resize', schedulePin);
    window.addEventListener('pageshow', schedulePin);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedulePin();
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      observer.disconnect();
      feed.removeEventListener('load', onMediaLoad, true);
      feed.removeEventListener('loadedmetadata', onMediaLoad, true);
      viewport?.removeEventListener('resize', schedulePin);
      viewport?.removeEventListener('scroll', schedulePin);
      window.removeEventListener('resize', schedulePin);
      window.removeEventListener('pageshow', schedulePin);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [schedulePin]);

  useEffect(() => {
    return () => {
      jumpRunRef.current += 1;
      if (pinFrameRef.current !== null) cancelAnimationFrame(pinFrameRef.current);
      if (jumpFrameRef.current !== null) cancelAnimationFrame(jumpFrameRef.current);
    };
  }, []);

  useEffect(() => {
    if (duo.peerTyping && atBottomRef.current) scrollToBottom();
  }, [duo.peerTyping]);

  useEffect(() => {
    if (!selectMode) return;
    setSelectedIds((current) => {
      const live = new Set(chatMessages.map((message) => message.id));
      const next = new Set([...current].filter((id) => live.has(id)));
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [chatMessages, selectMode]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const pendingRef = useRef<PendingAttachment[]>([]);
  pendingRef.current = pending;
  const uploadAbortRef = useRef(new Map<string, AbortController>());
  const uploadRunRef = useRef(0);
  useEffect(() => {
    return () => {
      pendingRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
      uploadAbortRef.current.forEach((controller) => controller.abort());
      uploadAbortRef.current.clear();
    };
  }, []);

  /**
   * Reads the day divider currently pinned to the top of the viewport. This is
   * how WhatsApp tells you which date the old messages you are scrolling
   * through belong to, without hiding the normal in-feed dividers.
   */
  function updateStickyDay() {
    const element = scrollRef.current;
    if (!element) return;
    const top = element.getBoundingClientRect().top + 2;
    const dividers = element.querySelectorAll<HTMLElement>('[data-day-label]');
    if (!dividers.length) {
      if (stickyDay) setStickyDay('');
      return;
    }
    let label = dividers[0]?.dataset.dayLabel || '';
    for (const divider of dividers) {
      if (divider.getBoundingClientRect().top <= top) {
        label = divider.dataset.dayLabel || label;
      } else {
        break;
      }
    }
    if (label !== stickyDay) setStickyDay(label);
  }

  function onScroll() {
    const element = scrollRef.current;
    if (!element) return;
    updateStickyDay();
    const scrollHeight = element.scrollHeight;
    const distance = scrollHeight - element.scrollTop - element.clientHeight;
    const near = distance <= NEAR_BOTTOM_PX;
    // A real user scroll-up must release the pin even when the feed height
    // changed in the same frame (lazy media can settle at the same time). A
    // programmatic pin writes lastScrollTopRef, so its own scroll event is not
    // mistaken for an upward move.
    const movedUp = element.scrollTop < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = element.scrollTop;
    if (near) {
      stickToBottomRef.current = true;
    } else if (movedUp) {
      stickToBottomRef.current = false;
    }
    atBottomRef.current = near;
    setAtBottom(near);
    if (near) setNewCount(0);

    // Only a genuine user scroll at the very top loads older history. An
    // initial programmatic jump must never be mistaken for reaching the top.
    const nearTop = element.scrollTop <= 16;
    const canScroll = scrollHeight > element.clientHeight + 40;
    if (
      !near &&
      nearTop &&
      canScroll &&
      duo.hasMoreMessages &&
      !duo.loadingOlder &&
      !olderScrollRef.current
    ) {
      // Remember the first row still on screen so the viewport can be restored
      // even if the browser also applies its own scroll anchoring.
      const containerTop = element.getBoundingClientRect().top;
      let anchor: HTMLElement | null = null;
      for (const row of Array.from(
        element.querySelectorAll<HTMLElement>('[data-message-id]')
      )) {
        if (row.getBoundingClientRect().bottom > containerTop) {
          anchor = row;
          break;
        }
      }
      olderScrollRef.current = {
        anchorId: anchor?.id || null,
        anchorTop: anchor ? anchor.getBoundingClientRect().top : 0,
        height: scrollHeight,
        scrollTop: element.scrollTop
      };
      void duo.loadOlderMessages().catch(() => undefined);
    }
  }

  function send() {
    if (editing) {
      if (!draft.trim()) return;
      duo.notifyTyping(false);
      void duo
        .editMessage(editing.id, draft)
        .then(() => {
          setDraft('');
          setEditing(null);
        })
        .catch((cause) =>
          duo.setError(cause instanceof Error ? cause.message : 'Message could not be edited')
        );
      return;
    }
    if (pending.length) {
      void sendPending();
      return;
    }
    if (!draft.trim()) return;
    duo.notifyTyping(false);
    if (duo.sendMessage(draft, 'CHAT', null, replyTarget?.id ?? null)) {
      setDraft('');
      setReplyTarget(null);
      scrollToBottom();
    }
  }

  function makePending(file: File): PendingAttachment {
    const mime = file.type || '';
    const kind: PendingAttachment['kind'] = mime.startsWith('image/')
      ? 'IMAGE'
      : mime.startsWith('video/')
        ? 'VIDEO'
        : mime.startsWith('audio/')
          ? 'AUDIO'
          : 'FILE';
    return {
      id: `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      kind,
      status: 'ready',
      progress: 0
    };
  }

  /** Adds files to the preview tray; nothing is uploaded until Send. */
  function queueFiles(files: File[], autoSend = false) {
    const items = files.map(makePending);
    setPending((current) => [...current, ...items]);
    if (autoSend) void uploadAttachments(items, draft.trim());
  }

  function updatePending(id: string, patch: Partial<PendingAttachment>) {
    setPending((current) =>
      current.map((item) => (item.id === id ? { ...item, ...patch } : item))
    );
  }

  function discardPending(id: string) {
    uploadAbortRef.current.get(id)?.abort();
    uploadAbortRef.current.delete(id);
    const item = pendingRef.current.find((entry) => entry.id === id);
    if (item?.uploadId) {
      // Explicit removal also deletes the server-side partial upload.
      void duo.cancelMediaUpload(item.uploadId, item.preparedFile ?? item.file);
    }
    setPending((current) => {
      const entry = current.find((item) => item.id === id);
      if (entry) URL.revokeObjectURL(entry.previewUrl);
      return current.filter((item) => item.id !== id);
    });
  }

  function cancelPending() {
    uploadRunRef.current += 1;
    uploadAbortRef.current.forEach((controller) => controller.abort());
    uploadAbortRef.current.clear();
    pendingRef.current.forEach((item) => {
      if (item.uploadId) {
        void duo.cancelMediaUpload(item.uploadId, item.preparedFile ?? item.file);
      }
    });
    setPending((current) => {
      current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
      return [];
    });
    setUploading(false);
  }

  async function uploadAttachments(items: PendingAttachment[], caption: string) {
    if (!items.length) return;
    const run = ++uploadRunRef.current;
    setUploading(true);
    let captionSent = false;
    let sentAny = false;
    const replyId = replyTarget?.id ?? null;

    for (const item of items) {
      if (run !== uploadRunRef.current) break;
      // Keep the privacy guard quiet for long uploads as well.
      holdMediaInteraction(10 * 60 * 1000);
      updatePending(item.id, { status: 'uploading', progress: 0, error: undefined });

      // Photos are resized/re-encoded before upload. Oversized videos are
      // compressed in the browser only when reasonably possible; enormous
      // videos go straight to the resumable uploader. Once prepared, the exact
      // bytes are kept in the tray so retry resumes the same server session.
      let uploadFile = item.preparedFile;
      let compressionUsed = false;
      if (!uploadFile) {
        if (item.kind === 'VIDEO') {
          const prepared = await prepareVideoForUpload(item.file, (fraction) =>
            updatePending(item.id, { progress: Math.round(fraction * 90) })
          );
          uploadFile = prepared.file;
          compressionUsed = prepared.compressed;
        } else {
          uploadFile = await prepareImageForUpload(item.file);
        }
        if (run !== uploadRunRef.current) break;
        updatePending(item.id, { preparedFile: uploadFile });
      }

      let sessionId = item.uploadId;
      let latestPercent = item.progress;
      const controller = new AbortController();
      uploadAbortRef.current.set(item.id, controller);

      const mapProgress = (progress: number) => {
        const value = compressionUsed ? 90 + Math.round(progress * 0.1) : progress;
        latestPercent = Math.min(99, value);
        updatePending(item.id, { progress: latestPercent });
      };

      const sent = await duo.sendMedia(
        uploadFile,
        replyId,
        mapProgress,
        !captionSent ? caption : '',
        controller.signal,
        {
          uploadId: sessionId,
          onSnapshot: (snapshot) => {
            sessionId = snapshot.uploadId;
            updatePending(item.id, {
              uploadId: snapshot.uploadId,
              uploadedBytes: snapshot.uploadedBytes,
              totalBytes: snapshot.totalBytes,
              nextIndex: snapshot.nextIndex
            });
          }
        }
      );
      uploadAbortRef.current.delete(item.id);
      if (run !== uploadRunRef.current) break;

      if (sent) {
        sentAny = true;
        if (!captionSent && caption) captionSent = true;
        discardPending(item.id);
        scrollToBottom();
      } else if (!controller.signal.aborted) {
        if (sessionId) {
          // Network drop: keep the server session and bytes, and let the user
          // retry from the last confirmed chunk.
          updatePending(item.id, {
            status: 'paused',
            uploadId: sessionId,
            progress: latestPercent,
            error: `Connection lost — tap retry to resume from ${latestPercent}%`
          });
        } else {
          updatePending(item.id, {
            status: 'error',
            error: 'Upload failed. Tap retry.',
            progress: 0
          });
        }
      }
    }

    if (run === uploadRunRef.current) setUploading(false);
    if (sentAny) {
      if (captionSent) setDraft('');
      setReplyTarget(null);
    }
  }

  function sendPending() {
    if (uploading) return;
    const batch = pending.filter((item) => item.status !== 'uploading');
    if (!batch.length) return;
    void uploadAttachments(batch, draft.trim());
  }

  function retryPending(id: string) {
    if (uploading) return;
    const item = pending.find((entry) => entry.id === id);
    if (item) void uploadAttachments([item], '');
  }

  function onMediaSelect(files: File[]) {
    queueFiles(files);
  }

  function onQuickSend(files: File[]) {
    queueFiles(files, true);
  }

  function onVoiceSend(blob: Blob) {
    const file =
      blob instanceof File
        ? blob
        : new File([blob], `voice-${Date.now()}.webm`, { type: 'audio/webm' });
    void duo.sendMedia(file, replyTarget?.id ?? null).then((sent) => {
      if (!sent) return;
      setReplyTarget(null);
      scrollToBottom();
    });
  }

  function startReply(message: Message) {
    setEditing(null);
    setReplyTarget(message);
    setActionMenu(null);
    setToolsOpen(false);
    window.setTimeout(
      () => document.querySelector<HTMLTextAreaElement>('.composer-field textarea')?.focus(),
      0
    );
  }

  function startEdit(message: Message) {
    if (message.senderId !== duo.user?.id) return;
    if (Date.now() - new Date(message.createdAt).getTime() > EDIT_WINDOW) {
      duo.setError('Messages can only be edited within 5 minutes.');
      return;
    }
    setReplyTarget(null);
    setEditing(message);
    setDraft(message.content);
    setActionMenu(null);
    window.setTimeout(() => {
      const field = document.querySelector<HTMLTextAreaElement>('.composer-field textarea');
      field?.focus();
      field?.setSelectionRange(message.content.length, message.content.length);
    }, 0);
  }

  function cancelEdit() {
    setEditing(null);
    setDraft('');
  }

  function scrollToMessage(id: string) {
    const item = displayItems.find((entry) => entry.messages.some((message) => message.id === id));
    if (!item) {
      duo.setNotice('The quoted message is not available.');
      return;
    }
    const element = document.getElementById(`msg-${item.key}`);
    stickToBottomRef.current = false;
    element?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setFlashId(id);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashId(''), 1600);
  }

  function openActionMenu(
    message: Message,
    ids: string[],
    editable: boolean,
    x: number,
    y: number
  ) {
    setActionMenu({
      message,
      ids,
      editable,
      x: Math.min(x, window.innerWidth - 190),
      y: Math.min(y, window.innerHeight - 170)
    });
  }

  function toggleSelected(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function enterSelectMode() {
    setToolsOpen(false);
    setSelectMode(true);
    setSelectedIds(new Set());
  }

  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds(new Set());
  }

  function openPeer(id: string) {
    setMobileConversationOpen(true);
    exitSelectMode();
    setReplyTarget(null);
    setEditing(null);
    setDraft('');
    void duo.selectPeer(id);
  }

  async function runConfirm() {
    if (!confirmAction) return;
    setBusy(true);
    try {
      if (confirmAction.type === 'archive') await duo.archiveChat();
      if (confirmAction.type === 'message') {
        await duo.deleteMessages(confirmAction.ids, { scope: confirmAction.scope });
      }
      if (confirmAction.type === 'bulk') {
        await duo.deleteMessages([...selectedIds], { scope: confirmAction.scope });
        exitSelectMode();
      }
      if (confirmAction.type === 'mine') {
        await duo.deleteAllForMe();
        exitSelectMode();
      }
      setConfirmAction(null);
    } catch (cause) {
      duo.setError(cause instanceof Error ? cause.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  }

  function openDeleteChat(peerId?: string) {
    setDeleteChatPeerId(peerId || duo.activePeerId || '');
    setDeleteChatScope('ME');
    setDeleteChatSenderScope('ALL');
    setDeleteChatFrom('');
    setDeleteChatTo('');
    setDeleteChatOpen(true);
  }

  async function removeChat(scope: 'ME' | 'BOTH_SIDES') {
    if (!removeChatTarget) return;
    setBusy(true);
    try {
      const count = await duo.deleteConversation({
        scope,
        senderScope: 'ALL',
        peerId: removeChatTarget.id,
        hideFromList: true
      });
      setRemoveChatTarget(null);
      duo.setNotice(
        `${removeChatTarget.name} removed from your chat list. ${count} message${count === 1 ? '' : 's'} moved to the Recycle Bin.`
      );
    } catch (cause) {
      duo.setError(cause instanceof Error ? cause.message : 'Could not remove chat');
    } finally {
      setBusy(false);
    }
  }

  async function runDeleteChat() {
    setBusy(true);
    try {
      const count = await duo.deleteConversation({
        scope: deleteChatScope,
        senderScope: deleteChatScope === 'BOTH_SIDES' ? deleteChatSenderScope : 'ALL',
        peerId: deleteChatPeerId || undefined,
        from: deleteChatFrom || undefined,
        to: deleteChatTo || undefined
      });
      setDeleteChatOpen(false);
      duo.setNotice(
        `Soft deleted ${count} message${count === 1 ? '' : 's'}. Recover or permanently delete them from the Recycle Bin.`
      );
    } catch (cause) {
      duo.setError(cause instanceof Error ? cause.message : 'Delete failed');
    } finally {
      setBusy(false);
    }
  }

  const deleted = duo.conversationStatus === 'DELETED';
  const archived = duo.conversationStatus === 'ARCHIVED';
  const selectedCount = selectedIds.size;
  const confirmCount =
    confirmAction?.type === 'message' ? confirmAction.ids.length : selectedCount;

  return (
    <div
      className={`chat-shell ${selectMode ? 'chat-select-mode' : ''} ${
        isHost
          ? `chat-shell-host ${mobileConversationOpen ? 'host-open' : 'host-list'}`
          : ''
      }`}
    >
      {isHost && (
        <aside className="chat-contact-list" aria-label="Conversations">
          <div className="chat-contact-head">
            <p className="text-sm font-semibold">Chats</p>
            <span className="muted text-[11px]">{duo.contacts.length}</span>
          </div>
          <div className="chat-contact-scroll">
            {duo.contacts.map((contact) => {
              const name = contact.displayName || contact.username;
              return (
                <div
                  key={contact.id}
                  role="button"
                  tabIndex={0}
                  className={`chat-contact ${contact.id === duo.activePeerId ? 'is-active' : ''}`}
                  onClick={() => openPeer(contact.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      openPeer(contact.id);
                    }
                  }}
                >
                  <span className="chat-avatar chat-avatar-sm">{name.charAt(0).toUpperCase()}</span>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{name}</span>
                        <span className="ai-tag" title="AI account">
                          AI
                        </span>
                      </span>
                      {contact.unread > 0 && (
                        <span className="chat-contact-badge">{contact.unread}</span>
                      )}
                    </span>
                    <span className="muted block truncate text-[11px]">
                      {contact.online
                        ? 'online'
                        : contact.lastSeenAt
                          ? formatLastSeen(contact.lastSeenAt)
                          : contact.lastMessageAt
                            ? formatDateTime(contact.lastMessageAt)
                            : 'new conversation'}
                    </span>
                  </span>
                  {isHost && (
                    <button
                      type="button"
                      className="chat-contact-remove"
                      aria-label={`Remove ${name} from chat list`}
                      title="Remove from chat list"
                      onClick={(event) => {
                        event.stopPropagation();
                        setRemoveChatTarget({ id: contact.id, name });
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              );
            })}
            {!duo.contacts.length && (
              <p className="muted px-3 py-3 text-xs">No accounts yet.</p>
            )}
          </div>
        </aside>
      )}

      <div className="chat-conversation">
        <div className="chat-head">
          <div className="flex min-w-0 items-center gap-2">
            {isHost && (
              <button
                type="button"
                className="icon-btn host-back"
                aria-label="Back to chats"
                onClick={() => setMobileConversationOpen(false)}
              >
                <ChevronLeft size={18} />
              </button>
            )}
            <div className="chat-person">
              <span className="chat-avatar">{ASSISTANT_AVATAR}</span>
              <div className="min-w-0 text-left">
                <p className="chat-name-line text-sm font-semibold">
                  <span className="truncate">{otherName}</span>
                  <span className="ai-tag" title="AI account">
                    AI
                  </span>
                </p>
                <p className="muted flex items-center gap-1.5 text-[11px]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      duo.peerTyping || peerOnline ? 'bg-emerald-400' : 'bg-slate-500'
                    }`}
                  />
                  {duo.peerTyping
                    ? 'typing…'
                    : peerOnline
                      ? 'online'
                      : formatLastSeen(peerLastSeen)}
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {selectMode ? (
              <Button className="!px-3 !py-1.5 text-xs" onClick={exitSelectMode}>
                Cancel
              </Button>
            ) : (
              <>
                <CallOrb />
                <button
                  className="icon-btn"
                  aria-label="Close chat"
                  title="Close chat"
                  onClick={duo.closePrivateChat}
                >
                  <X size={18} />
                </button>
                <div className="relative" ref={toolsRef}>
                  <button
                    className="icon-btn"
                    aria-label="Conversation options"
                    onClick={() => setToolsOpen((value) => !value)}
                  >
                    <MoreVertical size={17} />
                  </button>
                  {toolsOpen && (
                    <div className="panel dropdown-panel right-0 w-60 p-2">
                      <button
                        className="nav-item flex w-full items-center gap-2 text-left"
                        onClick={enterSelectMode}
                        disabled={!chatMessages.length}
                      >
                        <ListChecks size={15} /> Select messages
                      </button>
                      {isHost ? (
                        <>
                          <button
                            className="nav-item flex w-full items-center gap-2 text-left"
                            onClick={() => {
                              setToolsOpen(false);
                              setConfirmAction({ type: 'archive' });
                            }}
                            disabled={archived}
                          >
                            <Archive size={15} /> Archive conversation
                          </button>
                          <button
                            className="nav-item flex w-full items-center gap-2 text-left text-rose-200"
                            onClick={() => {
                              setToolsOpen(false);
                              openDeleteChat();
                            }}
                          >
                            <Trash2 size={15} /> Delete chat...
                          </button>
                          {archived && (
                            <button
                              className="nav-item flex w-full items-center gap-2 text-left"
                              onClick={() => {
                                setToolsOpen(false);
                                duo.navigate('RESTORE');
                              }}
                            >
                              <MessageCircle size={15} /> Restore conversation
                            </button>
                          )}
                        </>
                      ) : (
                        <button
                          className="nav-item flex w-full items-center gap-2 text-left text-rose-200"
                          onClick={() => {
                            setToolsOpen(false);
                            setConfirmAction({ type: 'mine' });
                          }}
                        >
                          <Trash2 size={15} /> Delete all my chat
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        <CallPanel />

        {archived && (
          <div className="chat-banner">
            <span>This conversation is archived. Messages are preserved.</span>
            <Button className="!px-2.5 !py-1.5 text-xs" onClick={() => duo.navigate('RESTORE')}>
              Restore
            </Button>
          </div>
        )}

        {deleted && (
          <div className="chat-banner chat-banner-danger">
            The previous conversation was deleted. The Host can recover it from the Admin dashboard.
          </div>
        )}

        <div className="panel chat-panel chat-panel-flat">
          <div className="chat-scroll-wrap">
            {stickyDay && (
              <div className="chat-day-sticky" aria-live="polite" aria-atomic="true">
                <span>{stickyDay}</span>
              </div>
            )}
            <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
            <div className="chat-feed" ref={feedRef}>
            {duo.loadingOlder && (
              <div className="chat-history-loader" aria-live="polite">
                <span className="chat-history-spinner" aria-hidden />
                <span>Loading earlier messages…</span>
              </div>
            )}
            {displayItems.map((item) => {
              const first = item.messages[0];
              const mine = first.senderId === duo.user?.id;
              const selected = item.messages.some((message) => selectedIds.has(message.id));
              const flash = item.messages.some((message) => message.id === flashId);
              return (
                <Fragment key={item.key}>
                  {item.dayLabel && (
                    <div
                      className="chat-day-divider"
                      role="separator"
                      data-day-label={item.dayLabel}
                    >
                      <span>{item.dayLabel}</span>
                    </div>
                  )}
                  <MessageRow
                    item={item}
                    mine={mine}
                    otherName={otherName}
                    userId={duo.user?.id || ''}
                    selected={selected}
                    selectMode={selectMode}
                    flash={flash}
                    onSelect={() => item.messages.forEach((message) => toggleSelected(message.id))}
                    onReply={() => startReply(first)}
                    onEdit={item.messages.length === 1 ? () => startEdit(first) : undefined}
                    onDelete={() =>
                      setConfirmAction({
                        type: 'message',
                        ids: item.messages.map((message) => message.id),
                        scope: 'ME'
                      })
                    }
                    onMenu={(x, y) =>
                      openActionMenu(
                        first,
                        item.messages.map((message) => message.id),
                        item.messages.length === 1,
                        x,
                        y
                      )
                    }
                    onQuote={scrollToMessage}
                    onOpenMedia={(messages, index) => {
                      if (selectMode) {
                        messages.forEach((message) => toggleSelected(message.id));
                        return;
                      }
                      setLightbox({ items: messages, index });
                    }}
                  />
                </Fragment>
              );
            })}
            {!chatMessages.length && (
              <EmptyState
                icon={<MessageCircle size={26} />}
                title={deleted ? 'Conversation deleted' : 'Start the conversation'}
                description={
                  deleted
                    ? 'New messages will begin a fresh conversation.'
                    : 'Only the two of you can see this conversation.'
                }
              />
            )}
            {duo.peerTyping && (
              <div className="typing-row">
                <span className="assistant-avatar small">{ASSISTANT_AVATAR}</span>
                <div className="typing-bubble">
                  <span className="typing-dots" aria-label={`${otherName} is typing`}>
                    <span />
                    <span />
                    <span />
                  </span>
                </div>
              </div>
            )}
            <div ref={bottomRef} />
            </div>
          </div>
            {(!atBottom || newCount > 0) && (
              <button
                type="button"
                className={`chat-jump ${newCount > 0 ? 'has-count' : ''}`}
                onClick={() => scrollToBottom()}
                aria-label={newCount > 0 ? `Scroll to ${newCount} new messages` : 'Scroll to latest'}
              >
                <ChevronDown size={18} />
                {newCount > 0 && (
                  <span>
                    {newCount} New Message{newCount === 1 ? '' : 's'}
                  </span>
                )}
              </button>
            )}
          </div>

          {selectMode && (
            <div className="chat-select-bar">
              <button
                type="button"
                className="muted inline-flex items-center gap-1.5 text-xs hover:text-white"
                onClick={() =>
                  setSelectedIds(
                    selectedCount === chatMessages.length
                      ? new Set()
                      : new Set(chatMessages.map((message) => message.id))
                  )
                }
              >
                <CheckCircle2 size={14} />
                {selectedCount === chatMessages.length && chatMessages.length > 0
                  ? 'Clear all'
                  : 'Select all'}
              </button>
              <span className="text-xs font-medium">{selectedCount} selected</span>
              <Button
                variant="danger"
                className="!px-3 !py-1.5 text-xs"
                disabled={selectedCount === 0}
                onClick={() => setConfirmAction({ type: 'bulk', scope: 'ME' })}
              >
                <Trash2 size={14} /> Delete for me
              </Button>
              {isHost && (
                <Button
                  variant="danger"
                  className="!px-3 !py-1.5 text-xs"
                  disabled={selectedCount === 0}
                  onClick={() => setConfirmAction({ type: 'bulk', scope: 'EVERYONE' })}
                >
                  <Trash2 size={14} /> Delete for everyone
                </Button>
              )}
            </div>
          )}

          <div className="chat-study-cta">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <BookOpen size={15} /> Study Mode
              </p>
              <p className="muted hidden text-[11px] leading-5 sm:block">
                Open the Study Assistant whenever you need a focused plan.
              </p>
            </div>
            <Button
              variant="primary"
              className="study-button"
              onClick={() => duo.enterStudyMode()}
            >
              <BookOpen size={18} />
              OPEN STUDY MODE
            </Button>
          </div>

          {!selectMode && (
            <ChatComposer
              value={draft}
              onChange={setDraft}
              onSend={send}
              onTyping={(typing) => duo.notifyTyping(typing)}
              onMediaSelect={onMediaSelect}
              onQuickSend={onQuickSend}
              onVoiceSend={onVoiceSend}
              pending={pending}
              uploading={uploading}
              onSendPending={sendPending}
              onCancelPending={cancelPending}
              onRemovePending={discardPending}
              onRetryPending={retryPending}
              replyTo={replyTarget}
              replyAuthor={
                replyTarget
                  ? replyTarget.senderId === duo.user?.id
                    ? 'your message'
                    : otherName
                  : undefined
              }
              onCancelReply={() => setReplyTarget(null)}
              editing={editing}
              onCancelEdit={cancelEdit}
            />
          )}
        </div>
      </div>

      {actionMenu && (
        <>
          <div className="message-menu-backdrop" onClick={() => setActionMenu(null)} />
          <div
            className="message-action-menu"
            style={{ left: actionMenu.x, top: actionMenu.y }}
            role="menu"
          >
            <button type="button" role="menuitem" onClick={() => startReply(actionMenu.message)}>
              <Reply size={15} /> Reply
            </button>
            {actionMenu.editable &&
              actionMenu.message.senderId === duo.user?.id &&
              Date.now() - new Date(actionMenu.message.createdAt).getTime() <= EDIT_WINDOW && (
                <button type="button" role="menuitem" onClick={() => startEdit(actionMenu.message)}>
                  <Pencil size={15} /> Edit
                </button>
              )}
            {isHost ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="is-danger"
                  onClick={() => {
                    setConfirmAction({ type: 'message', ids: actionMenu.ids, scope: 'ME' });
                    setActionMenu(null);
                  }}
                >
                  <Trash2 size={15} /> Delete for me
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="is-danger"
                  onClick={() => {
                    setConfirmAction({ type: 'message', ids: actionMenu.ids, scope: 'EVERYONE' });
                    setActionMenu(null);
                  }}
                >
                  <Trash2 size={15} /> Delete for everyone
                </button>
              </>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                onClick={() => {
                  setConfirmAction({ type: 'message', ids: actionMenu.ids, scope: 'ME' });
                  setActionMenu(null);
                }}
              >
                <Trash2 size={15} /> Delete
              </button>
            )}
          </div>
        </>
      )}

      {lightbox && (
        <MediaLightbox
          items={lightbox.items}
          index={lightbox.index}
          onIndex={(index) => setLightbox((current) => (current ? { ...current, index } : current))}
          onClose={() => setLightbox(null)}
        />
      )}

      <Modal
        open={confirmAction !== null}
        title={
          confirmAction?.type === 'archive'
            ? 'Archive this conversation?'
            : confirmAction?.type === 'bulk'
              ? `Delete ${selectedCount} message${selectedCount === 1 ? '' : 's'}?`
              : confirmAction?.type === 'mine'
                ? 'Clear all chat for you?'
                : `Delete ${confirmCount} message${confirmCount === 1 ? '' : 's'}?`
        }
        onClose={() => setConfirmAction(null)}
      >
        <p className="muted text-sm leading-6">
          {confirmAction?.type === 'archive'
            ? 'Messages and timestamps are preserved. The conversation is removed from active Chat and can be reopened with RESTORE.'
            : (confirmAction?.type === 'bulk' || confirmAction?.type === 'message') &&
                confirmAction.scope === 'EVERYONE'
              ? 'Delete for everyone hides this message for both Host and Guest. Both copies go to the Recycle Bin and the Host can restore them from the Admin dashboard.'
              : confirmAction?.type === 'bulk' || confirmAction?.type === 'message'
                ? 'This is a soft delete from your side only. The other participant keeps their copy. The Host can recover deleted messages from the Admin dashboard.'
                : 'Your view is cleared, but the other participant keeps the conversation. New messages still arrive normally.'}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={() => setConfirmAction(null)}>Cancel</Button>
          <Button
            variant={confirmAction?.type === 'archive' ? 'primary' : 'danger'}
            onClick={runConfirm}
            disabled={busy}
          >
            {busy
              ? 'Working…'
              : confirmAction?.type === 'bulk'
                ? confirmAction.scope === 'EVERYONE'
                  ? 'Delete selected for everyone'
                  : 'Delete selected for me'
                : confirmAction?.type === 'message' && confirmAction.scope === 'EVERYONE'
                  ? 'Delete for everyone'
                  : confirmAction?.type === 'mine'
                    ? 'Clear my chat'
                    : confirmAction?.type === 'archive'
                      ? 'Archive'
                      : 'Delete for me'}
          </Button>
        </div>
      </Modal>

      <Modal
        open={deleteChatOpen}
        title="Delete chat"
        onClose={() => setDeleteChatOpen(false)}
      >
        <p className="muted text-sm leading-6">
          Soft delete this chat. Deleted messages go to the Recycle Bin and can be recovered or
          permanently deleted by the Host.
        </p>
        <div className="mt-4 space-y-2">
          <button
            type="button"
            className={`flex w-full items-start gap-3 rounded-xl border p-3 text-left ${
              deleteChatScope === 'ME'
                ? 'border-fuchsia-400/40 bg-fuchsia-500/10'
                : 'border-white/10 bg-black/15'
            }`}
            onClick={() => setDeleteChatScope('ME')}
          >
            <span className="mt-0.5 h-4 w-4 rounded-full border border-white/40">
              {deleteChatScope === 'ME' && (
                <span className="block h-full w-full rounded-full bg-fuchsia-400" />
              )}
            </span>
            <span>
              <span className="block text-sm font-medium">Delete for me</span>
              <span className="muted block text-xs">Only your view is hidden. The other side keeps their copy.</span>
            </span>
          </button>
          <button
            type="button"
            className={`flex w-full items-start gap-3 rounded-xl border p-3 text-left ${
              deleteChatScope === 'BOTH_SIDES'
                ? 'border-fuchsia-400/40 bg-fuchsia-500/10'
                : 'border-white/10 bg-black/15'
            }`}
            onClick={() => setDeleteChatScope('BOTH_SIDES')}
          >
            <span className="mt-0.5 h-4 w-4 rounded-full border border-white/40">
              {deleteChatScope === 'BOTH_SIDES' && (
                <span className="block h-full w-full rounded-full bg-fuchsia-400" />
              )}
            </span>
            <span>
              <span className="block text-sm font-medium">Delete all chat for both sides</span>
              <span className="muted block text-xs">Both Host and Guest copies are soft deleted to Recycle Bin.</span>
            </span>
          </button>
        </div>

        <div className="mt-4 grid gap-2 rounded-xl border border-white/10 bg-black/15 p-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="field-label">From date</span>
            <input
              type="date"
              className="field"
              value={deleteChatFrom}
              onChange={(event) => setDeleteChatFrom(event.target.value)}
            />
          </label>
          <label className="block text-xs">
            <span className="field-label">To date</span>
            <input
              type="date"
              className="field"
              value={deleteChatTo}
              onChange={(event) => setDeleteChatTo(event.target.value)}
            />
          </label>
          <p className="muted text-[11px] leading-5 sm:col-span-2">
            Leave both dates empty to delete the whole chat. Set one or both dates to delete only
            messages from that period.
          </p>
        </div>

        {deleteChatScope === 'BOTH_SIDES' && (
          <div className="mt-4 rounded-xl border border-white/10 bg-black/15 p-3">
            <p className="text-sm font-medium">Which messages should be deleted on both sides?</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {(
                [
                  ['MINE', 'Only my messages'],
                  ['THEIRS', 'Only their messages'],
                  ['ALL', 'Both of our messages']
                ] as const
              ).map(([value, label]) => (
                <Button
                  key={value}
                  className="!px-3 !py-1.5 text-xs"
                  variant={deleteChatSenderScope === value ? 'primary' : 'ghost'}
                  onClick={() => setDeleteChatSenderScope(value)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={() => setDeleteChatOpen(false)}>Cancel</Button>
          <Button variant="danger" onClick={() => void runDeleteChat()} disabled={busy}>
            {busy ? 'Working…' : 'Delete chat'}
          </Button>
        </div>
      </Modal>

      <Modal
        open={removeChatTarget !== null}
        title={`Remove ${removeChatTarget?.name || 'chat'} from your list?`}
        onClose={() => setRemoveChatTarget(null)}
      >
        <p className="muted text-sm leading-6">
          Choose one action. Both moves soft delete this chat and send the messages to the Recycle
          Bin, where the Host can restore them.
        </p>
        <div className="mt-5 grid gap-2">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/15 p-3 text-left transition hover:border-fuchsia-300/40 hover:bg-fuchsia-500/10"
            onClick={() => void removeChat('ME')}
            disabled={busy}
          >
            <span>
              <span className="block text-sm font-medium">Delete all chat for me</span>
              <span className="muted block text-xs">
                Only your copy is hidden. {removeChatTarget?.name || 'They'} keeps theirs.
              </span>
            </span>
            <Trash2 size={16} className="shrink-0 text-rose-200" />
          </button>
          <button
            type="button"
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/15 p-3 text-left transition hover:border-fuchsia-300/40 hover:bg-fuchsia-500/10"
            onClick={() => void removeChat('BOTH_SIDES')}
            disabled={busy}
          >
            <span>
              <span className="block text-sm font-medium">Delete for everyone</span>
              <span className="muted block text-xs">
                Both copies are hidden and kept in the Recycle Bin.
              </span>
            </span>
            <Trash2 size={16} className="shrink-0 text-rose-200" />
          </button>
        </div>
        <div className="mt-4 flex justify-end">
          <Button onClick={() => setRemoveChatTarget(null)}>Cancel</Button>
        </div>
      </Modal>
    </div>
  );
}

function MessageRow({
  item,
  mine,
  otherName,
  userId,
  selected,
  selectMode,
  flash,
  onSelect,
  onReply,
  onEdit,
  onDelete,
  onMenu,
  onQuote,
  onOpenMedia
}: {
  item: DisplayItem;
  mine: boolean;
  otherName: string;
  userId: string;
  selected: boolean;
  selectMode: boolean;
  flash: boolean;
  onSelect: () => void;
  onReply: () => void;
  onEdit?: () => void;
  onDelete: () => void;
  onMenu: (x: number, y: number) => void;
  onQuote: (id: string) => void;
  onOpenMedia: (messages: Message[], index: number) => void;
}) {
  const message = item.messages[0];
  const last = item.messages[item.messages.length - 1];
  const [offset, setOffset] = useState(0);
  const touchRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (longPressRef.current) clearTimeout(longPressRef.current);
    };
  }, []);

  const hasMedia = Boolean(item.media || message.attachmentId);
  const bubbleClass = [
    mine ? 'bubble bubble-sent chat-bubble' : 'study-ai-bubble chat-bubble',
    hasMedia ? 'chat-bubble-media' : '',
    selected ? 'bubble-selected' : '',
    flash ? 'message-flash' : ''
  ]
    .filter(Boolean)
    .join(' ');

  function clearLongPress() {
    if (longPressRef.current) clearTimeout(longPressRef.current);
    longPressRef.current = null;
  }

  const bubble = (
    <div
      className={bubbleClass}
      onClick={selectMode ? onSelect : undefined}
      onDoubleClick={selectMode ? undefined : onReply}
      onContextMenu={(event) => {
        if (selectMode) return;
        event.preventDefault();
        onMenu(event.clientX, event.clientY);
      }}
      onTouchStart={(event) => {
        const touch = event.touches[0];
        touchRef.current = { x: touch.clientX, y: touch.clientY, moved: false };
        if (!selectMode) {
          clearLongPress();
          longPressRef.current = setTimeout(() => {
            onMenu(touch.clientX, touch.clientY);
            longPressRef.current = null;
          }, 550);
        }
      }}
      onTouchMove={(event) => {
        const start = touchRef.current;
        if (!start || selectMode) return;
        const touch = event.touches[0];
        const dx = touch.clientX - start.x;
        const dy = Math.abs(touch.clientY - start.y);
        if (Math.abs(dx) > 8 || dy > 8) {
          start.moved = true;
          clearLongPress();
        }
        if (dx > 0 && dy < 40) setOffset(Math.min(dx, 84));
      }}
      onTouchEnd={() => {
        clearLongPress();
        if (offset > 56) onReply();
        setOffset(0);
        touchRef.current = null;
      }}
      role={selectMode ? 'button' : undefined}
      aria-pressed={selectMode ? selected : undefined}
    >
      {selectMode && selected && (
        <span className="selection-check">
          <Check size={11} />
        </span>
      )}

      {message.replyTo || message.replyToId ? (
        <button
          type="button"
          className="quoted-message"
          onClick={(event) => {
            event.stopPropagation();
            if (message.replyTo) onQuote(message.replyTo.id);
          }}
        >
          <span className="quoted-bar" />
          <span className="min-w-0 flex-1 text-left">
            <span className="quoted-author">
              {message.replyTo?.senderId === userId ? 'You' : otherName}
            </span>
            <span className="quoted-text">
              {message.replyTo
                ? message.replyTo.content || attachmentLabel(message.replyTo as Message)
                : 'Original message unavailable'}
            </span>
          </span>
        </button>
      ) : null}

      {item.media ? (
        <MediaGrid messages={item.messages} onOpen={onOpenMedia} />
      ) : message.attachmentId ? (
        message.attachmentKind === 'VIDEO' ? (
          <MediaGrid messages={[message]} onOpen={onOpenMedia} />
        ) : message.attachmentKind === 'AUDIO' ? (
          <AudioBubble message={message} />
        ) : message.attachmentKind === 'IMAGE' ? (
          <MediaGrid messages={[message]} onOpen={onOpenMedia} />
        ) : (
          <DocumentBubble message={message} />
        )
      ) : null}

      {message.content && !item.media && (
        <p className="whitespace-pre-wrap break-words text-sm leading-6">{message.content}</p>
      )}

      <div className={`chat-bubble-meta ${mine ? 'justify-end' : 'justify-start'}`}>
        <span>{formatTime(last.createdAt)}</span>
        {last.editedAt && <span className="chat-edited">edited</span>}
        {last.attachmentSize && last.attachmentKind !== 'IMAGE' ? (
          <span>{formatFileSize(last.attachmentSize)}</span>
        ) : null}
        {mine && (
          <MessageStatus message={last} otherName={otherName} />
        )}
      </div>
    </div>
  );

  const content = (
    <div
      style={{ transform: offset ? `translateX(${offset}px)` : undefined }}
      className={`relative chat-bubble-wrap${hasMedia ? ' has-media' : ''}`}
    >
      {offset > 12 && (
        <span className="swipe-reply-hint" style={{ opacity: Math.min(offset / 60, 1) }}>
          <Reply size={16} />
        </span>
      )}
      {bubble}
    </div>
  );

  return mine ? (
    <div id={`msg-${item.key}`} className="message-row mine" data-message-id={message.id}>
      {content}
    </div>
  ) : (
    <div id={`msg-${item.key}`} className="study-ai-row chat-ai-row" data-message-id={message.id}>
      <span className="assistant-avatar small">{ASSISTANT_AVATAR}</span>
      {content}
    </div>
  );
}

function MessageStatus({ message, otherName }: { message: Message; otherName: string }) {
  if (message.readAt) {
    return (
      <span className="inline-flex items-center gap-1 opacity-80" title="Waiting to send">
        <Clock size={11} /> Sending…
      </span>
    );
  }
  if (message.readAt) {
    return (
      <span
        className="inline-flex items-center gap-1 text-emerald-200/85"
        title={`Seen by ${otherName} — visible only to you`}
      >
        <Eye size={11} /> Seen
      </span>
    );
  }
  if (message.deliveredAt) {
    return (
      <span
        className="inline-flex items-center gap-1"
        title={`Delivered to ${otherName} — visible only to you`}
      >
        <CheckCheck size={11} /> Delivered
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1" title="Sent — visible only to you">
      <Check size={11} /> Sent
    </span>
  );
}
