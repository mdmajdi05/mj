'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  RefreshCw,
  Ticket,
  Video,
  VideoOff,
  Volume2,
  VolumeX
} from 'lucide-react';
import { useDuo } from '@/hooks/useDuoApp';
import type { CallType } from '@/lib/types';
import { Button, Modal } from '@/components/ui';

const otherName = (role?: string) => (role === 'HOST' ? 'User' : 'Host');

const outputLabel = (mode: string) =>
  mode === 'BLUETOOTH' ? 'Bluetooth' : mode === 'SPEAKER' ? 'Speaker' : 'Earpiece';

/**
 * One Speaker control only.
 * - No Bluetooth: a single tap toggles Earpiece <-> Speaker.
 * - Bluetooth available: a tap opens a dropdown with all three outputs.
 */
function SpeakerControl({ compact = false }: { compact?: boolean }) {
  const duo = useDuo();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', handler);
    return () => window.removeEventListener('mousedown', handler);
  }, [open]);

  const size = compact ? 14 : 14;
  const label = outputLabel(duo.audioOutput);

  if (!duo.bluetoothAvailable) {
    return (
      <button
        type="button"
        className={`call-panel-btn ${duo.audioOutput === 'SPEAKER' ? 'is-on' : ''}`}
        onClick={() =>
          duo.setAudioOutput(duo.audioOutput === 'SPEAKER' ? 'EARPIECE' : 'SPEAKER')
        }
        title={`Switch output to ${duo.audioOutput === 'SPEAKER' ? 'Earpiece' : 'Speaker'}`}
      >
        <Volume2 size={size} /> {label}
      </button>
    );
  }

  return (
    <span ref={wrapRef} className="call-speaker-wrap">
      <button
        type="button"
        className="call-panel-btn is-on"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Audio output"
        onClick={() => setOpen((value) => !value)}
      >
        <Volume2 size={size} /> {label}
      </button>
      {open && (
        <span className="call-speaker-menu" role="menu">
          {(['EARPIECE', 'SPEAKER', 'BLUETOOTH'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="menuitemradio"
              aria-checked={duo.audioOutput === mode}
              className={`call-panel-btn ${duo.audioOutput === mode ? 'is-on' : ''}`}
              onClick={() => {
                duo.setAudioOutput(mode);
                setOpen(false);
              }}
            >
              {outputLabel(mode)}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

/**
 * Controls the other participant's microphone.
 * - Allowed + active: a large red Mute button.
 * - Disabled by this side: a small UNMUTE button (confirmation required).
 * - Allowed but self-muted by them: a neutral status, no action needed.
 */
function RemoteMicControl({ compact = false }: { compact?: boolean }) {
  const duo = useDuo();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const name = otherName(duo.user?.role);

  if (!duo.remotePermissionOn) {
    return (
      <>
        <button
          type="button"
          className="call-panel-btn is-on"
          onClick={() => setConfirmOpen(true)}
        >
          UNMUTE {name}
        </button>
        <Modal
          open={confirmOpen}
          title={`Turn on ${name}'s microphone?`}
          onClose={() => setConfirmOpen(false)}
        >
          <p className="muted text-sm leading-6">
            This switches {name}&apos;s microphone ON. They can then mute or unmute
            their own microphone independently.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button onClick={() => setConfirmOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                setConfirmOpen(false);
                duo.setPeerMic(true);
              }}
            >
              Turn on
            </Button>
          </div>
        </Modal>
      </>
    );
  }

  if (duo.remoteMicOn === false) {
    return (
      <span className="call-panel-status">{name} mic: Muted</span>
    );
  }

  return (
    <button
      type="button"
      className={compact ? 'call-panel-btn is-end' : 'call-panel-mute-big'}
      onClick={() => duo.setPeerMic(false)}
      title={`Mute ${name}'s microphone`}
    >
      <VolumeX size={compact ? 14 : 18} /> Mute {name}&apos;s mic
    </button>
  );
}

/**
 * The small offer control in Chat and Study. It deliberately never looks or
 * reads like a call: tapping it opens a purchase confirmation, and the session
 * only starts after "Buy".
 *
 * During a session the same control opens the same three controls in a sheet.
 */
export function CallOrb() {
  const duo = useDuo();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [selectedMode, setSelectedMode] = useState<CallType>('AUDIO');
  const state = duo.callState;
  const inCall =
    state === 'ACTIVE' || state === 'CONNECTING' || state === 'RECONNECTING';
  const cls =
    state === 'ACTIVE'
      ? 'call-orb-active'
      : state === 'RECONNECTING'
        ? 'call-orb-reconnecting'
        : inCall
          ? 'call-orb-ringing'
          : '';
  const isHost = duo.user?.role === 'HOST';
  const name = otherName(duo.user?.role);
  const canRequest = duo.micMutedByPeer || duo.remoteSpeakerOn === false;

  return (
    <>
      <button
        type="button"
        className={`call-orb ${cls}`}
        title="Offer"
        aria-label="Offer"
        onClick={() => {
          if (inCall) setOptionsOpen(true);
          else {
            setSelectedMode('AUDIO');
            setConfirmOpen(true);
          }
        }}
      >
        <span className="call-orb-ring" aria-hidden="true" />
        <Ticket size={20} />
      </button>

      <Modal
        open={confirmOpen}
        title="Are you sure you want to buy this?"
        onClose={() => setConfirmOpen(false)}
      >
        <p className="muted text-sm leading-6">
          This unlocks the private session for this conversation.
        </p>
        <div className="mt-4 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Session mode">
          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === 'AUDIO'}
            className={`call-mode-btn ${selectedMode === 'AUDIO' ? 'is-on' : ''}`}
            onClick={() => setSelectedMode('AUDIO')}
          >
            <Mic size={15} /> Audio
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === 'VIDEO'}
            className={`call-mode-btn ${selectedMode === 'VIDEO' ? 'is-on' : ''}`}
            onClick={() => setSelectedMode('VIDEO')}
          >
            <Video size={15} /> Video
          </button>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={() => setConfirmOpen(false)}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => {
              setConfirmOpen(false);
              void duo.callAction(selectedMode);
            }}
          >
            Buy
          </Button>
        </div>
      </Modal>

      <Modal
        open={optionsOpen}
        title="Session options"
        onClose={() => setOptionsOpen(false)}
      >
        <div className="call-options">
          <button
            type="button"
            className={`call-option ${duo.micMutedByPeer ? 'is-on' : ''}`}
            onClick={duo.toggleMic}
            disabled={duo.micMutedByPeer}
          >
            <span className="call-option-label">
              {duo.micMutedByPeer
                ? `Your mic is disabled by ${name}`
                : duo.micOn
                  ? 'Mute my mic'
                  : 'Unmute my mic'}
            </span>
            <span className="call-option-hint">
              {duo.micMutedByPeer
                ? 'Only they can grant it again — send a request'
                : duo.micOn
                  ? 'Stop sending your voice'
                  : 'Start sending your voice'}
            </span>
          </button>

          <button
            type="button"
            className={`call-option ${duo.localVideoOn ? 'is-on' : ''}`}
            onClick={duo.toggleVideo}
          >
            <span className="call-option-label">
              {duo.localVideoOn ? 'Turn camera off' : 'Turn camera on'}
            </span>
            <span className="call-option-hint">
              {duo.localVideoOn
                ? 'Stop sending your camera video'
                : 'Share live video during this session'}
            </span>
          </button>

          {duo.localVideoOn && (
            <button
              type="button"
              className="call-option"
              onClick={() => void duo.switchCamera()}
            >
              <span className="call-option-label">Switch camera</span>
              <span className="call-option-hint">
                Current: {duo.cameraFacing === 'user' ? 'Front' : 'Back'}
              </span>
            </button>
          )}

          <div className="call-option">
            <span className="call-option-label">Speaker</span>
            <div className="call-option-row mt-1">
              <SpeakerControl compact />
            </div>
          </div>

          <div className="call-option">
            <span className="call-option-label">
              {name}&apos;s microphone:{' '}
              {!duo.remotePermissionOn
                ? 'Disabled by you'
                : duo.remoteMicOn === false
                  ? 'Muted'
                  : 'Active'}
            </span>
            <div className="call-option-row mt-1">
              <RemoteMicControl compact />
            </div>
          </div>

          {canRequest && (
            <button
              type="button"
              className="call-option"
              onClick={() => {
                duo.requestHostAudioPermission();
                setOptionsOpen(false);
              }}
            >
              <span className="call-option-label">Request audio</span>
              <span className="call-option-hint">
                The other side must accept before audio changes
              </span>
            </button>
          )}

          {isHost && (
            <Button
              variant="danger"
              className="mt-1 w-full"
              onClick={() => {
                setOptionsOpen(false);
                duo.hangup();
              }}
            >
              End
            </Button>
          )}
        </div>
      </Modal>
    </>
  );
}

function VideoStage({ expanded, onToggleExpand }: { expanded: boolean; onToggleExpand: () => void }) {
  const duo = useDuo();
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const name = otherName(duo.user?.role);

  useEffect(() => {
    const el = remoteVideoRef.current;
    if (!el) return;
    const stream = duo.remoteStreamRef.current;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [duo.remoteStreamRef, duo.remoteStreamVersion, duo.remoteVideoOn, expanded]);

  useEffect(() => {
    const el = localVideoRef.current;
    if (!el) return;
    const stream = duo.localStreamRef.current;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [duo.localStreamRef, duo.localStreamVersion, duo.localVideoOn, expanded]);

  const showRemoteVideo =
    duo.remoteVideoOn && duo.remotePermissionOn && duo.callState !== 'RECONNECTING';

  return (
    <div className={`call-video-stage ${expanded ? 'is-expanded' : ''}`}>
      <div className="call-video-remote-wrap">
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          muted
          className={`call-video-remote ${showRemoteVideo ? '' : 'opacity-0'}`}
        />
        {!showRemoteVideo && (
          <div className="call-video-placeholder">
            <VideoOff size={18} />
            <span>
              {duo.callState === 'RECONNECTING'
                ? 'Reconnecting video…'
                : !duo.remotePermissionOn
                  ? `${name} muted`
                  : `${name} camera off`}
            </span>
          </div>
        )}
        <button
          type="button"
          className="call-video-expand"
          onClick={onToggleExpand}
          aria-label={expanded ? 'Minimize video' : 'Expand video'}
          title={expanded ? 'Minimize video' : 'Expand video'}
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
      </div>

      {duo.localVideoOn && (
        <video
          ref={localVideoRef}
          autoPlay
          playsInline
          muted
          className={`call-video-local ${duo.cameraFacing === 'user' ? 'is-mirrored' : ''}`}
        />
      )}
    </div>
  );
}

/**
 * In-session panel with controls on both sides:
 * 1. Mic — this side's own microphone.
 * 2. Camera — toggle & flip local video.
 * 3. Speaker — output routing (Earpiece / Speaker / Bluetooth).
 * 4. Remote mic control — allow or disable the other participant's mic.
 */
export function CallPanel() {
  const duo = useDuo();
  const [videoExpanded, setVideoExpanded] = useState(false);
  const [videoCollapsed, setVideoCollapsed] = useState(false);
  const state = duo.callState;
  const active =
    state === 'ACTIVE' || state === 'CONNECTING' || state === 'RECONNECTING';
  if (!active) return null;

  const isHost = duo.user?.role === 'HOST';
  const name = otherName(duo.user?.role);
  const reconnectAttempt = duo.callReconnectAttempt;
  const showVideoStage =
    !videoCollapsed && (duo.callType === 'VIDEO' || duo.localVideoOn || duo.remoteVideoOn);
  const ownStatus = duo.micMutedByPeer ? `Disabled by ${name}` : duo.micOn ? 'Active' : 'Muted';
  const remoteStatus = !duo.remotePermissionOn
    ? 'Disabled by you'
    : duo.remoteMicOn === false
      ? 'Muted'
      : 'Active';

  return (
    <div className="call-panel" role="group" aria-label="Session controls">
      {showVideoStage && (
        <VideoStage
          expanded={videoExpanded}
          onToggleExpand={() => setVideoExpanded((value) => !value)}
        />
      )}

      <div className="call-panel-status-row">
        <span>Your mic: {ownStatus}</span>
        <span>
          {name} mic: {remoteStatus}
        </span>
        {(duo.callType === 'VIDEO' || duo.localVideoOn || duo.remoteVideoOn) && (
          <button
            type="button"
            className="text-left text-[11px] font-medium text-purple-200 underline-offset-2 hover:underline"
            onClick={() => setVideoCollapsed((value) => !value)}
          >
            {videoCollapsed ? 'Show video' : 'Hide video'}
          </button>
        )}
        {state === 'RECONNECTING' && (
          <span className="call-panel-status">
            {reconnectAttempt && reconnectAttempt > 0
              ? `Reconnecting (waiting)… (${reconnectAttempt})`
              : 'Reconnecting (waiting)…'}
          </span>
        )}
      </div>

      <div className="call-panel-actions">
        <button
          type="button"
          className={`call-panel-btn ${!duo.micOn ? 'is-on' : ''}`}
          onClick={duo.toggleMic}
          disabled={duo.micMutedByPeer}
          title={
            duo.micMutedByPeer
              ? `${name} disabled your microphone. Only they can grant it again.`
              : undefined
          }
        >
          {duo.micOn ? <Mic size={14} /> : <MicOff size={14} />}
          {duo.micMutedByPeer ? 'Mic disabled' : duo.micOn ? 'Mute mic' : 'Unmute mic'}
        </button>

        <button
          type="button"
          className={`call-panel-btn ${duo.localVideoOn ? 'is-on' : ''}`}
          onClick={duo.toggleVideo}
          title={duo.localVideoOn ? 'Turn camera off' : 'Turn camera on'}
        >
          {duo.localVideoOn ? <Video size={14} /> : <VideoOff size={14} />}
          {duo.localVideoOn ? 'Cam on' : 'Cam off'}
        </button>

        {duo.localVideoOn && (
          <button
            type="button"
            className="call-panel-btn"
            onClick={() => void duo.switchCamera()}
            title="Switch front/back camera"
          >
            <RefreshCw size={14} /> Flip
          </button>
        )}

        <SpeakerControl />

        <RemoteMicControl />

        {(duo.micMutedByPeer || duo.remoteSpeakerOn === false) && (
          <button
            type="button"
            className="call-panel-btn is-on"
            onClick={duo.requestHostAudioPermission}
          >
            Request audio
          </button>
        )}

        {isHost && (
          <button type="button" className="call-panel-btn is-end" onClick={duo.hangup}>
            End
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Compact global indicator for a call that keeps running while the user is on
 * another screen. It intentionally shows only the call status: no message
 * text, names or other content. "Open" returns to the in-call panel on Study.
 */
export function OngoingCallBar() {
  const duo = useDuo();
  const state = duo.callState;
  const inCall =
    state === 'ACTIVE' || state === 'CONNECTING' || state === 'RECONNECTING';
  // Chat and Study already render the full CallPanel inline.
  if (!inCall || duo.screen === 'CHAT' || duo.screen === 'STUDY') return null;

  const reconnecting = state !== 'ACTIVE';

  return (
    <div
      className={`incoming-call-bar incoming-offer ${
        reconnecting ? 'call-bar-warn' : ''
      }`}
      role="region"
      aria-label="Ongoing audio call"
    >
      <span className="call-bar-dot" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">
          {reconnecting
            ? 'Reconnecting… (waiting)'
            : duo.callType === 'VIDEO'
              ? 'Video call active'
              : 'Audio call active'}
        </p>
      </div>
      <div className="incoming-actions">
        {duo.user?.role === 'HOST' && (
          <Button variant="danger" onClick={duo.hangup}>
            End
          </Button>
        )}
        <Button variant="primary" onClick={() => {
          duo.navigate('STUDY');
          // Opening from the background is a user gesture, so it is the safest
          // moment to re-arm playback or re-acquire a suspended microphone.
          void duo.resumeSessionIfNeeded();
        }}>
          Open
        </Button>
      </div>
    </div>
  );
}

/**
 * Incoming offer shown as a small bottom popup. "Pay" accepts, "Reject"
 * declines. Nothing here reveals what the session actually is.
 */
export function IncomingCallBar() {
  const duo = useDuo();
  if (!duo.incomingCall) return null;

  // Host-written copy, never message text or personal details.
  const title =
    duo.prefs.notificationTexts?.CALL_INCOMING?.trim() || 'New activity';
  const acceptText = duo.prefs.callAcceptText?.trim() || 'Pay';
  const rejectText = duo.prefs.callRejectText?.trim() || 'Reject';

  return (
    <div className="incoming-call-bar incoming-offer" role="dialog" aria-label="Offer">
      <span className="call-bar-dot" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{title}</p>
        <p className="muted flex items-center gap-1 truncate text-[11px]">
          {duo.incomingCall.callType === 'VIDEO' && <Video size={11} />}
          {duo.incomingCall.callType === 'VIDEO'
            ? 'Pay to unlock this video offer'
            : 'Pay to unlock this offer'}
        </p>
      </div>
      <div className="incoming-actions">
        <Button variant="danger" onClick={duo.declineIncoming}>
          {rejectText}
        </Button>
        <Button variant="primary" onClick={() => void duo.acceptCall()}>
          {acceptText}
        </Button>
      </div>
    </div>
  );
}

/**
 * The other side asked for audio. Answering here is the only way their audio
 * state changes; nothing is forced.
 */
export function MicRequestBar() {
  const duo = useDuo();
  if (!duo.incomingMicRequest) return null;

  // Host-written copy, never message text or personal details. The mic prompt
  // keeps its own Accept/Reject verbs; the Admin call labels are for offers.
  const title =
    duo.prefs.notificationTexts?.CALL_INCOMING?.trim() || 'New activity';

  return (
    <div className="incoming-call-bar incoming-offer" role="dialog" aria-label="Offer">
      <span className="call-bar-dot" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{title}</p>
        <p className="muted truncate text-[11px]">Accept to continue</p>
      </div>
      <div className="incoming-actions">
        <Button variant="danger" onClick={duo.declineMicRequest}>
          Reject
        </Button>
        <Button variant="primary" onClick={duo.acceptMicRequest}>
          Accept
        </Button>
      </div>
    </div>
  );
}
