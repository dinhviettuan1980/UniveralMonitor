import type { WebSocket } from 'ws';
import type { StatusResponse } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import { screenOnBlockedReason } from '../schedule/guardrails.js';
import type { EventLog } from '../storage/event-log.js';
import type { SettingsStore } from '../storage/stores.js';
import type { PlaybackQueue } from './playback-queue.js';
import { CALL_FRAME_JPEG, CALL_FRAME_PCM, type SpeakerHub } from './speaker-hub.js';

/** A forgotten call ends on its own. */
export const MAX_CALL_MS = 30 * 60_000;

interface Call {
  socket: WebSocket;
  since: number;
  video: boolean;
  release: () => void;
  timer: NodeJS.Timeout;
  reaction?: string;
}

/**
 * Video calls from the iOS app (/ws?role=call): the owner's front camera
 * (JPEG frames) and voice (16 kHz PCM) go to the speaker page, which shows
 * them full screen on the phone by the cage. The bird is seen and heard back
 * through the normal live stream. Ambient music and lessons wait meanwhile.
 * After 19:00 the screen stays dark: voice only.
 *
 * Caller messages: binary frames whose first byte is CALL_FRAME_JPEG or
 * CALL_FRAME_PCM. Server → caller: {type:'ready', video} | {type:'ended', reason}.
 */
export class CallHub {
  private call: Call | undefined;

  constructor(
    private readonly o: {
      speaker: SpeakerHub;
      queue: PlaybackQueue;
      settings: SettingsStore;
      events: EventLog;
      bus: EventBus;
      log: Logger;
      timezone: string;
      reactions?: {
        begin(kind: 'call', name: string): string;
        end(token: string): Promise<unknown>;
      };
    },
  ) {
    o.speaker.onPageChange(() => {
      if (this.call && !o.speaker.supports('call')) this.end('Trang Loa trên điện thoại vừa ngắt');
    });
  }

  status(): NonNullable<StatusResponse['call']> {
    return this.call
      ? { active: true, since: new Date(this.call.since).toISOString(), video: this.call.video }
      : { active: false, video: false };
  }

  accept(socket: WebSocket): void {
    const reply = (msg: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };
    if (!this.o.speaker.supports('call')) {
      reply({
        type: 'ended',
        reason: this.o.speaker.connected
          ? 'Loa trên điện thoại (app BirdMonitor) là bản cũ: cập nhật app BirdMonitor để gọi video'
          : 'Trang Loa trên điện thoại chưa mở',
      });
      socket.close(1000);
      return;
    }
    if (this.call) this.end('Có cuộc gọi mới từ máy khác');
    const video = !screenOnBlockedReason(new Date(), this.o.timezone);
    const volume = this.o.settings.get().audio.talkVolumePercent / 100;
    if (!this.o.speaker.callStart({ volume, video })) {
      reply({ type: 'ended', reason: 'Trang Loa không nhận cuộc gọi' });
      socket.close(1000);
      return;
    }
    const call: Call = {
      socket,
      since: Date.now(),
      video,
      release: this.o.queue.hold(),
      timer: setTimeout(() => this.end('Cuộc gọi tự kết thúc sau 30 phút'), MAX_CALL_MS),
      reaction: this.o.reactions?.begin('call', 'Gọi video với bé'),
    };
    this.call = call;
    reply({ type: 'ready', video });
    this.o.events.info(
      'call',
      video ? 'Bạn gọi video cho bé' : 'Bạn gọi cho bé (chỉ tiếng, ngoài giờ bật màn hình)',
    );
    this.o.bus.emit('status.changed', 'call');
    socket.on('message', (raw, isBinary) => {
      if (this.call !== call || !isBinary) return;
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.concat(raw as Buffer[]);
      if (buf.length < 2) return;
      if (buf[0] === CALL_FRAME_PCM || (buf[0] === CALL_FRAME_JPEG && call.video))
        this.o.speaker.callFrame(buf);
    });
    socket.on('close', () => {
      if (this.call === call) this.end();
    });
    socket.on('error', () => {
      if (this.call === call) this.end();
    });
  }

  end(reason?: string): void {
    const call = this.call;
    if (!call) return;
    this.call = undefined;
    clearTimeout(call.timer);
    call.release();
    this.o.speaker.callEnd();
    if (call.socket.readyState === call.socket.OPEN) {
      call.socket.send(JSON.stringify({ type: 'ended', reason: reason ?? 'Đã kết thúc' }));
      call.socket.close(1000);
    }
    const min = Math.round((Date.now() - call.since) / 60_000);
    this.o.events.info('call', `Kết thúc cuộc gọi (${min} phút)${reason ? `: ${reason}` : ''}`);
    this.o.bus.emit('status.changed', 'call');
    if (call.reaction) void this.o.reactions?.end(call.reaction).catch(() => undefined);
  }
}
