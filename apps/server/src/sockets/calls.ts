import type { Server, Socket } from 'socket.io';
import { CallStatus, Role } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { writeAudit } from '../lib/audit';
import type { AuthUser } from '../middleware/auth';
import { emitToUser, notifyUser } from '../services/notifier';
import { peerFor } from '../services/peer';

type SignalPayload = { callId?: string; kind?: string; signal?: unknown };

// A ringing participant who drops for a moment gets this long to reconnect
// before the call is declined. Active calls never use this timer.
const RINGING_DISCONNECT_GRACE_MS = 20_000;
const CALL_SWEEP_INTERVAL_MS = 60_000;
// Last-resort cleanup only. Reconnection is unlimited until the call is ended
// or declined, so a call is retired only when BOTH participants have been gone
// for a full day (for example both apps were force-killed and never reopened).
// While even one participant is present the call is never auto-ended.
const BOTH_LEFT_RETIRE_MS = 24 * 60 * 60_000;

const ringingGraceTimers = new Map<string, NodeJS.Timeout>();
let callWatchdogTimer: NodeJS.Timeout | null = null;

function ringingGraceKey(callId: string, userId: string) {
  return `${callId}:${userId}`;
}

function clearRingingGrace(callId: string, userId: string) {
  const key = ringingGraceKey(callId, userId);
  const timer = ringingGraceTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    ringingGraceTimers.delete(key);
  }
}

/**
 * Delays the "no-answer" decline for a ringing participant that just dropped.
 * The timer re-checks the call, so a reconnect or accept wins the race.
 */
function scheduleRingingGrace(callId: string, userId: string) {
  const key = ringingGraceKey(callId, userId);
  if (ringingGraceTimers.has(key)) return;

  const timer = setTimeout(async () => {
    ringingGraceTimers.delete(key);
    try {
      const call = await prisma.call.findUnique({
        where: { id: callId },
        include: { participants: true }
      });
      if (call?.status !== CallStatus.RINGING) return;
      const participant = call.participants.find((entry) => entry.userId === userId);
      if (!participant?.leftAt) return; // reconnected in time

      await prisma.call.update({
        where: { id: call.id },
        data: { status: CallStatus.DECLINED, endedAt: new Date() }
      });
      for (const entry of call.participants) {
        if (entry.userId === userId) {
          emitToUser(entry.userId, 'call:left', { callId: call.id });
        } else {
          emitToUser(entry.userId, 'call:ended', {
            callId: call.id,
            reason: 'no-answer'
          });
        }
      }
    } catch (error) {
      console.error('Ringing call grace cleanup failed', error);
    }
  }, RINGING_DISCONNECT_GRACE_MS);
  timer.unref?.();
  ringingGraceTimers.set(key, timer);
}

/**
 * Safety net: retires calls where both participants have been gone for a full
 * day. A single participant reconnecting (or staying connected) never triggers
 * this, so an active call can keep retrying for as long as needed.
 */
async function sweepStaleCalls() {
  const now = Date.now();
  const bothLeftBefore = new Date(now - BOTH_LEFT_RETIRE_MS);
  const stale = await prisma.call.findMany({
    where: {
      status: { in: [CallStatus.RINGING, CallStatus.ACTIVE] },
      participants: { every: { leftAt: { lt: bothLeftBefore } } }
    },
    include: { participants: true }
  });

  for (const call of stale) {
    // Re-check atomically so a participant who rejoins mid-sweep is not retired.
    const retired = await prisma.call.updateMany({
      where: {
        id: call.id,
        status: { in: [CallStatus.RINGING, CallStatus.ACTIVE] },
        participants: { every: { leftAt: { lt: bothLeftBefore } } }
      },
      data: { status: CallStatus.ENDED, endedAt: new Date() }
    });
    if (retired.count === 0) continue;

    for (const participant of call.participants) {
      emitToUser(participant.userId, 'call:status', {
        callId: call.id,
        status: 'ENDED'
      });
      emitToUser(participant.userId, 'call:ended', {
        callId: call.id,
        reason: 'expired'
      });
    }
  }
}

export function startCallWatchdog() {
  if (callWatchdogTimer) return;
  callWatchdogTimer = setInterval(() => {
    void sweepStaleCalls().catch((error) =>
      console.error('Call watchdog sweep failed', error)
    );
  }, CALL_SWEEP_INTERVAL_MS);
  callWatchdogTimer.unref?.();
}

/**
 * Privacy cleanup for a socket that drops (refresh, tab close, network loss,
 * screen lock). Active calls survive so the participant can rejoin; ringing
 * calls get a short grace period before being declined.
 */
export async function endCallsForDisconnect(userId: string, username: string) {
  const calls = await prisma.call.findMany({
    where: {
      status: { in: [CallStatus.RINGING, CallStatus.ACTIVE] },
      participants: { some: { userId } }
    },
    include: { participants: true }
  });

  for (const call of calls) {
    const participant = call.participants.find((entry) => entry.userId === userId);
    // Keep the original leftAt on repeated disconnects so the stale-call
    // watchdog can still retire a session nobody is returning to.
    const wasPresent = !participant?.leftAt;
    if (wasPresent) {
      await prisma.callParticipant.updateMany({
        where: { callId: call.id, userId },
        data: { leftAt: new Date() }
      });
    }

    if (call.status === CallStatus.RINGING) {
      // Do not kill a ringing call because of a two-second drop. Only RINGING
      // takes this path; a declined call is never revived by the grace timer.
      scheduleRingingGrace(call.id, userId);
      continue;
    }

    // An active session survives a dropped network, a refresh or a locked
    // screen. The other side shows "reconnecting" and the session resumes as
    // soon as the participant is back. Only the Host can end it.
    if (wasPresent) {
      for (const entry of call.participants) {
        if (entry.userId !== userId) {
          emitToUser(entry.userId, 'call:peer-offline', {
            callId: call.id,
            userId,
            username
          });
        }
      }
    }
  }
}

export function registerCallSocketHandlers(_io: Server, socket: Socket) {
  const user = socket.data.user as AuthUser;

  const emitError = (message: string) => socket.emit('call:error', { error: message });

  const otherUser = () => peerFor(user.id);

  const callFor = async (callId?: string) => {
    if (!callId) return null;
    return prisma.call.findUnique({
      where: { id: callId },
      include: {
        participants: {
          include: { user: { select: { username: true, role: true } } }
        }
      }
    });
  };

  const isParticipant = (call: Awaited<ReturnType<typeof callFor>>) =>
    Boolean(call?.participants.some((participant) => participant.userId === user.id));

  const endForBoth = async (callId: string, reason: string) => {
    const call = await callFor(callId);
    if (!call) return;
    await prisma.call.update({
      where: { id: call.id },
      data: { status: CallStatus.ENDED, endedAt: new Date() }
    });
    for (const participant of call.participants) {
      emitToUser(participant.userId, 'call:ended', { callId: call.id, reason });
    }
  };

  /**
   * Mic = the input the other side hears. Speaker = the output this side
   * hears. `micOn` combines both mute reasons; `speakerOn` is controlled only
   * by its owner.
   */
  const micStatePayload = (call: NonNullable<Awaited<ReturnType<typeof callFor>>>) => ({
    callId: call.id,
    participants: call.participants.map((participant) => ({
      userId: participant.userId,
      micOn: !participant.selfMuted && !participant.mutedByPeer,
      selfMuted: participant.selfMuted,
      mutedByPeer: participant.mutedByPeer,
      speakerOn: participant.speakerOn
    }))
  });

  const broadcastMicState = async (callId: string) => {
    const call = await callFor(callId);
    if (!call) return;
    const payload = micStatePayload(call);
    for (const participant of call.participants) {
      emitToUser(participant.userId, 'call:mic-state', payload);
    }
  };

  socket.on('call:invite', async () => {
    const other = await otherUser();
    if (!other) {
      emitError('The second account is not configured.');
      return;
    }

    const existing = await prisma.call.findFirst({
      where: {
        status: { in: [CallStatus.RINGING, CallStatus.ACTIVE] },
        participants: { some: { userId: { in: [user.id, other.id] } } }
      },
      include: { participants: true }
    });
    if (existing) {
      const abandoned = existing.participants.every((participant) => participant.leftAt);
      if (!abandoned) {
        emitError(
          existing.participants.some((participant) => participant.userId === other.id)
            ? 'The other participant is already in a call.'
            : 'You are already in a call.'
        );
        return;
      }
      // Nobody is connected to it any more; retire the stale session.
      await prisma.call.update({
        where: { id: existing.id },
        data: { status: CallStatus.ENDED, endedAt: new Date() }
      });
    }

    const [minePref, otherPref] = await Promise.all([
      prisma.userPreference.findUnique({ where: { userId: user.id } }),
      prisma.userPreference.findUnique({ where: { userId: other.id } })
    ]);
    // Each account chooses the default state of the other participant's mic.
    // The Host controls the Guest mic; the Guest controls the Host mic.
    const hostPref = user.role === Role.HOST ? minePref : otherPref;
    const guestPref = user.role === Role.GUEST ? minePref : otherPref;
    const hostMicDenied = !(guestPref?.defaultPeerMicOn ?? false);
    const guestMicDenied = !(hostPref?.defaultPeerMicOn ?? true);

    const call = await prisma.call.create({
      data: {
        status: CallStatus.RINGING,
        participants: {
          create: [
            {
              userId: user.id,
              mutedByPeer: user.role === Role.HOST ? hostMicDenied : guestMicDenied
            },
            {
              userId: other.id,
              mutedByPeer: other.role === Role.HOST ? hostMicDenied : guestMicDenied
            }
          ]
        }
      }
    });

    await notifyUser({
      userId: other.id,
      actorId: user.id,
      eventType: 'CALL_INCOMING',
      payload: { callId: call.id },
      push: true
    });
    emitToUser(other.id, 'call:incoming', {
      callId: call.id,
      from: user.username,
      createdAt: call.startedAt
    });
    socket.emit('call:created', { callId: call.id, startedAt: call.startedAt });

    const timer = setTimeout(async () => {
      const current = await prisma.call.findUnique({ where: { id: call.id } });
      if (current?.status !== CallStatus.RINGING) return;
      await prisma.call.update({
        where: { id: call.id },
        data: { status: CallStatus.DECLINED, endedAt: new Date() }
      });
      await endForBoth(call.id, 'no-answer');
    }, 60_000);
    timer.unref?.();
  });

  socket.on('call:start', () => {
    socket.emit('call:status', { hint: 'Use call:invite' });
  });

  socket.on('call:accept', async (payload: { callId?: string }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;
    if (call.status !== CallStatus.RINGING && call.status !== CallStatus.ACTIVE) return;

    await prisma.call.update({
      where: { id: call.id },
      data: { status: CallStatus.ACTIVE }
    });
    await prisma.callParticipant.updateMany({
      where: { callId: call.id, userId: user.id },
      data: { joinedAt: new Date(), leftAt: null }
    });
    clearRingingGrace(call.id, user.id);
    for (const participant of call.participants) {
      emitToUser(participant.userId, 'call:accepted', { callId: call.id, startedAt: call.startedAt });
      emitToUser(participant.userId, 'call:status', {
        callId: call.id,
        status: 'ACTIVE',
        startedAt: call.startedAt
      });
    }
    await broadcastMicState(call.id);
  });

  socket.on('call:decline', async (payload: { callId?: string }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;
    if (call.status !== CallStatus.RINGING) return;
    await prisma.call.update({
      where: { id: call.id },
      data: { status: CallStatus.DECLINED, endedAt: new Date() }
    });
    for (const participant of call.participants) {
      emitToUser(participant.userId, 'call:ended', {
        callId: call.id,
        reason: 'declined'
      });
    }
  });

  socket.on('call:leave', async (payload: { callId?: string }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;

    // Leaving the private surface pauses the session: it does not end it. The
    // other side is told the participant went offline so the UI can show a
    // reconnecting state without dropping the session.
    await prisma.callParticipant.updateMany({
      where: { callId: call.id, userId: user.id },
      data: { leftAt: new Date() }
    });
    for (const participant of call.participants) {
      if (participant.userId !== user.id) {
        emitToUser(participant.userId, 'call:peer-offline', {
          callId: call.id,
          userId: user.id,
          username: user.username
        });
      }
    }
  });

  socket.on('call:end', async (payload: { callId?: string }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;

    // Only the Host can end a session for good. A Guest leaving only pauses
    // their side, so the Host keeps the session open.
    if (user.role !== Role.HOST) {
      await prisma.callParticipant.updateMany({
        where: { callId: call.id, userId: user.id },
        data: { leftAt: new Date() }
      });
      for (const participant of call.participants) {
        if (participant.userId !== user.id) {
          emitToUser(participant.userId, 'call:peer-offline', {
            callId: call.id,
            userId: user.id,
            username: user.username
          });
        }
      }
      return;
    }

    await prisma.call.update({
      where: { id: call.id },
      data: { status: CallStatus.ENDED, endedAt: new Date() }
    });
    await writeAudit(user.id, 'END_AUDIO_CALL', call.id);
    for (const participant of call.participants) {
      emitToUser(participant.userId, 'call:ended', {
        callId: call.id,
        reason: 'host-ended'
      });
    }
  });

  socket.on('call:reconnect', async (payload: { callId?: string }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;
    socket.emit('call:status', {
      callId: call.id,
      status: call.status,
      startedAt: call.startedAt
    });
  });

  /**
   * Resumes an existing session after a socket reconnect, refresh, page hide or
   * network handover. Idempotent: repeated callers do not re-notify the peer or
   * rewrite join state unless this participant was actually away.
   */
  socket.on('call:rejoin', async (payload: { callId?: string }) => {
    const call = payload?.callId
      ? await callFor(payload.callId)
      : await prisma.call.findFirst({
          where: {
            status: { in: [CallStatus.RINGING, CallStatus.ACTIVE] },
            participants: { some: { userId: user.id } }
          },
          orderBy: { startedAt: 'desc' },
          include: {
            participants: {
              include: { user: { select: { username: true, role: true } } }
            }
          }
        });
    if (!call || !isParticipant(call)) {
      // The session was retired while this side was away: only the reconnecting
      // user is told to close it.
      socket.emit(
        'call:status',
        payload?.callId ? { callId: payload.callId, status: 'ENDED' } : { status: 'ENDED' }
      );
      socket.emit('call:left', payload?.callId ? { callId: payload.callId } : {});
      return;
    }
    if (call.status !== CallStatus.RINGING && call.status !== CallStatus.ACTIVE) {
      socket.emit('call:status', { callId: call.id, status: 'ENDED' });
      socket.emit('call:left', { callId: call.id });
      return;
    }

    const me = call.participants.find((participant) => participant.userId === user.id);
    const wasAbsent = Boolean(me?.leftAt);
    const shouldJoin = wasAbsent || !me?.joinedAt;
    if (shouldJoin) {
      await prisma.callParticipant.updateMany({
        where: { callId: call.id, userId: user.id },
        data: { joinedAt: new Date(), leftAt: null }
      });
      clearRingingGrace(call.id, user.id);
    }

    socket.emit('call:status', {
      callId: call.id,
      status: call.status,
      startedAt: call.startedAt
    });

    // Only a participant who was actually away needs a peer notification. The
    // reconnect loop emits rejoin repeatedly, so this stays idempotent.
    if (shouldJoin) {
      const target = call.participants.find((participant) => participant.userId !== user.id);
      if (target) {
        emitToUser(target.userId, 'call:peer-rejoined', {
          callId: call.id,
          userId: user.id,
          username: user.username
        });
      }
    }
    // Restore every mute/speaker choice so a refresh never silently mutes a
    // microphone or a speaker.
    await broadcastMicState(call.id);
  });

  socket.on('call:signal', async (payload: SignalPayload) => {
    if (!payload?.callId || !payload.signal) return;
    if (!['offer', 'answer', 'ice'].includes(String(payload.kind))) return;
    const call = await callFor(payload.callId);
    if (!call || !isParticipant(call)) return;
    // Both RINGING (offer/answer startup) and ACTIVE (ICE restarts) carry
    // signals. A participant with leftAt may still be reconnecting because the
    // rejoin write and the ICE restart can race, so only non-participants and
    // retired calls are rejected here.
    if (call.status !== CallStatus.RINGING && call.status !== CallStatus.ACTIVE) return;

    const target = call.participants.find((participant) => participant.userId !== user.id);
    if (!target) return;
    emitToUser(target.userId, 'call:signal', {
      callId: call.id,
      fromUserId: user.id,
      kind: payload.kind,
      signal: payload.signal
    });
  });

  /**
   * A participant's own microphone toggle (their input, heard by the other
   * side). Turning it back on is refused while the other side has muted it:
   * only whoever muted it can restore it.
   */
  socket.on('call:mic-status', async (payload: { callId?: string; enabled?: boolean }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;
    const me = call.participants.find((participant) => participant.userId === user.id);
    if (!me) return;
    const enabled = Boolean(payload?.enabled);
    if (enabled && me.mutedByPeer) {
      socket.emit('call:mic-locked', { callId: call.id });
      return;
    }
    await prisma.callParticipant.update({
      where: { callId_userId: { callId: call.id, userId: user.id } },
      data: { selfMuted: !enabled }
    });
    await broadcastMicState(call.id);
  });

  /**
   * Remote microphone control: this participant mutes the other side's input
   * so their own speaker stops receiving it. Only the participant who muted it
   * can turn it back on.
   */
  socket.on('call:remote-mic', async (payload: { enabled?: boolean }) => {
    const call = await prisma.call.findFirst({
      where: {
        status: CallStatus.ACTIVE,
        participants: { some: { userId: user.id } }
      },
      include: {
        participants: { include: { user: { select: { role: true } } } }
      }
    });
    if (!call) {
      emitError('No active session.');
      return;
    }

    const target = call.participants.find((participant) => participant.userId !== user.id);
    if (!target) return;

    const enabled = Boolean(payload?.enabled);
    await prisma.callParticipant.update({
      where: { callId_userId: { callId: call.id, userId: target.userId } },
      // Granting permission also switches the target microphone ON; after that
      // they can mute/unmute their own microphone independently.
      data: enabled
        ? { mutedByPeer: false, selfMuted: false }
        : { mutedByPeer: true }
    });
    await broadcastMicState(call.id);
  });

  /**
   * A participant's own speaker (their listening). Only they can change it;
   * the other side may request it, never force it.
   */
  socket.on('call:speaker-status', async (payload: { callId?: string; enabled?: boolean }) => {
    const call = await callFor(payload?.callId);
    if (!call || !isParticipant(call)) return;
    await prisma.callParticipant.update({
      where: { callId_userId: { callId: call.id, userId: user.id } },
      data: { speakerOn: Boolean(payload?.enabled) }
    });
    await broadcastMicState(call.id);
  });

  /** Either side asks to be audible again. The other side decides. */
  socket.on('call:mic-request', async () => {
    const call = await prisma.call.findFirst({
      where: {
        status: CallStatus.ACTIVE,
        participants: { some: { userId: user.id } }
      },
      include: { participants: true }
    });
    if (!call) {
      emitError('No active session.');
      return;
    }
    const target = call.participants.find((participant) => participant.userId !== user.id);
    if (!target) return;
    emitToUser(target.userId, 'call:mic-request', {
      callId: call.id,
      from: user.username
    });
  });

  /**
   * The requested side accepted: they turn their own speaker back on, and the
   * requester's microphone is released so the request can be heard.
   */
  socket.on('call:mic-request:answer', async (payload: { accepted?: boolean }) => {
    const call = await prisma.call.findFirst({
      where: {
        status: CallStatus.ACTIVE,
        participants: { some: { userId: user.id } }
      },
      include: { participants: true }
    });
    if (!call) return;
    const target = call.participants.find((participant) => participant.userId !== user.id);
    if (!target) return;
    const accepted = Boolean(payload?.accepted);
    if (accepted) {
      await prisma.callParticipant.update({
        where: { callId_userId: { callId: call.id, userId: target.userId } },
        data: { mutedByPeer: false, selfMuted: false }
      });
      await prisma.callParticipant.update({
        where: { callId_userId: { callId: call.id, userId: user.id } },
        data: { speakerOn: true }
      });
      await broadcastMicState(call.id);
    }
    emitToUser(target.userId, 'call:mic-request:result', { accepted });
  });
}
