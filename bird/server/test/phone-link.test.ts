import { EventEmitter } from 'node:events';
import net from 'node:net';
import { LanTunnel } from '../src/device/lan-tunnel.js';
import { describe, expect, it } from 'vitest';
import { CameraRouter } from '../src/device/camera-router.js';
import {
  FRAME_AUDIO,
  FRAME_SHOT,
  FRAME_TCP,
  FRAME_VIDEO,
  PhoneLink,
} from '../src/device/phone-link.js';
import { EventBus } from '../src/events/bus.js';
import { AudioHub, type AudioChunk } from '../src/stream/audio-hub.js';
import { MjpegHub } from '../src/stream/mjpeg-hub.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;

/** Minimal stand-in for a ws WebSocket: records what the server sends. */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  bin: Buffer[] = [];
  send(data: string | Buffer) {
    if (Buffer.isBuffer(data)) {
      this.bin.push(data);
      this.emit('sent-binary', data);
    } else {
      const m = JSON.parse(data) as Record<string, unknown>;
      this.sent.push(m);
      this.emit('sent', m);
    }
  }
  ping() {}
  terminate() {
    this.close();
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
  /** Phone → server. */
  text(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)), false);
  }
  binary(kind: number, payload: Buffer) {
    this.emit('message', Buffer.concat([Buffer.from([kind]), payload]), true);
  }
  last(type: string) {
    return [...this.sent].reverse().find((m) => m.type === type);
  }
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

function setup() {
  const bus = new EventBus();
  const statuses: unknown[] = [];
  const phone = new PhoneLink(
    bus,
    log,
    { video: { size: '1280x720', fps: 10, quality: 70 }, facing: 'front', zoom: 100 },
    (s) => statuses.push(s),
  );
  const camera = new CameraRouter(phone);
  const socket = new FakeSocket();
  return { bus, phone, camera, socket, statuses };
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe('PhoneLink (RemoteDesk app as the camera)', () => {
  it('turns video on for the first viewer and off after the last', async () => {
    const { bus, phone, camera, socket } = setup();
    phone.accept(socket as never);
    expect(socket.last('camera')).toMatchObject({ facing: 'front', zoom: 100 });
    const hub = new MjpegHub(camera, { name: 'video', log, bus, idleCloseMs: 5 });
    const frames: Buffer[] = [];
    const unsubscribe = hub.subscribe({ deliver: (f) => frames.push(f), close: noop });
    await tick();
    expect(socket.last('video')).toMatchObject({ on: true, size: '1280x720', fps: 10 });
    socket.binary(FRAME_VIDEO, JPEG);
    socket.binary(FRAME_VIDEO, Buffer.from('not a jpeg'));
    expect(frames).toHaveLength(1);
    expect(hub.latestFrame()).toEqual(JPEG);
    unsubscribe();
    await tick(30);
    expect(socket.last('video')).toMatchObject({ on: false });
    await hub.shutdown();
  });

  it('streams microphone PCM behind a WAV header, block aligned', async () => {
    const { bus, phone, camera, socket } = setup();
    phone.accept(socket as never);
    const hub = new AudioHub(camera, { name: 'audio', log, bus, keepAlive: true });
    const got: AudioChunk[] = [];
    hub.subscribe({ deliver: (c) => got.push(c), close: noop });
    await tick();
    expect(socket.last('audio')).toMatchObject({ on: true });
    socket.binary(FRAME_AUDIO, Buffer.alloc(8)); // before the format: dropped
    socket.text({ type: 'audio_format', sampleRate: 22050, channels: 1, bits: 16 });
    socket.binary(FRAME_AUDIO, Buffer.alloc(9)); // odd length: last byte cut
    expect(got[0]).toMatchObject({ kind: 'header', format: { sampleRate: 22050, blockAlign: 2 } });
    expect(got[1]).toMatchObject({ kind: 'pcm' });
    expect((got[1] as { data: Buffer }).data.length).toBe(8);
    await hub.shutdown();
  });

  it('answers snapshots and fails them when the phone goes away', async () => {
    const { phone, camera, socket } = setup();
    phone.accept(socket as never);
    const shot = camera.snapshot();
    const req = socket.last('shot') as { id: number };
    const id = Buffer.alloc(4);
    id.writeUInt32BE(req.id);
    socket.binary(FRAME_SHOT, Buffer.concat([id, JPEG]));
    await expect(shot).resolves.toEqual(JPEG);

    const pending = camera.snapshot();
    socket.close();
    await expect(pending).rejects.toThrow(/mất kết nối/);
    await expect(camera.snapshot()).rejects.toThrow(/chưa kết nối/);
  });

  it('feeds battery to the power watch and reports the phone in the probe', async () => {
    const { phone, camera, socket, statuses } = setup();
    await expect(camera.probe()).rejects.toThrow(/chưa kết nối/);
    phone.accept(socket as never);
    socket.text({ type: 'hello', app: 'RemoteDesk', ver: '0.2.0', model: 'SM-A720F' });
    socket.text({ type: 'status', level: 81, charging: true, tempC: 33.5, screenOn: false });
    expect(statuses).toHaveLength(1);
    expect(phone.info).toMatchObject({ model: 'SM-A720F', ver: '0.2.0' });
    await expect(camera.probe()).resolves.toBeUndefined();
    socket.text({ type: 'camera', open: false, error: 'Camera đang bị app khác dùng' });
    await expect(camera.probe()).rejects.toThrow(/app khác/);
  });

  it('probe fails when shots go unanswered even though the microphone still streams', async () => {
    const { phone, camera, socket } = setup();
    phone.accept(socket as never);
    socket.text({ type: 'audio_format', sampleRate: 16000, channels: 1, bits: 16 });
    socket.binary(FRAME_AUDIO, Buffer.alloc(320));
    await expect(camera.probe()).resolves.toBeUndefined();
    // Camera stuck: two shots time out while sound keeps arriving.
    await expect(camera.snapshot({ timeoutMs: 5 })).rejects.toThrow(/không gửi ảnh kịp/);
    socket.binary(FRAME_AUDIO, Buffer.alloc(320));
    await expect(camera.probe()).resolves.toBeUndefined();
    await expect(camera.snapshot({ timeoutMs: 5 })).rejects.toThrow(/không gửi ảnh kịp/);
    await expect(camera.probe()).rejects.toThrow(/camera treo/);
    // Any picture clears it.
    socket.binary(FRAME_VIDEO, JPEG);
    await expect(camera.probe()).resolves.toBeUndefined();
  });

  it('a reconnecting app replaces the old connection and gets the wanted state', async () => {
    const { bus, phone, camera, socket } = setup();
    phone.accept(socket as never);
    const hub = new AudioHub(camera, { name: 'audio', log, bus, keepAlive: true });
    hub.subscribe({ deliver: noop, close: noop });
    await tick();
    const second = new FakeSocket();
    phone.accept(second as never);
    expect(socket.readyState).toBe(3);
    hub.restartUpstream();
    await tick(30);
    expect(second.last('audio')).toMatchObject({ on: true });
    await hub.shutdown();
  });

  it('tunnels TCP to the home LAN through the phone (Tapo plugs)', async () => {
    const { phone, socket } = setup();
    phone.accept(socket as never);
    // Fake phone: accepts 192.168.1.50:80 and answers every request with "pong:<data>".
    socket.on('sent', (m: { type: string; id: number; host?: string }) => {
      if (m.type === 'tcp_open')
        socket.text(
          m.host === '192.168.1.50'
            ? { type: 'tcp_opened', id: m.id }
            : { type: 'tcp_error', id: m.id, message: 'không trong mạng nhà' },
        );
      if (m.type === 'lan_scan')
        socket.text({ type: 'lan_scan', id: m.id, hosts: ['192.168.1.50'] });
    });
    socket.on('sent-binary', (b: Buffer) => {
      if (b[0] !== FRAME_TCP) return;
      socket.emit(
        'message',
        Buffer.concat([b.subarray(0, 5), Buffer.from('pong:'), b.subarray(5)]),
        true,
      );
    });
    await expect(phone.lanScan(80)).resolves.toEqual(['192.168.1.50']);
    const lan = new LanTunnel(phone, log);
    const addr = await lan.address('192.168.1.50');
    expect(addr).toMatch(/^127\.0\.0\.1:\d+$/);
    const [host, port] = addr.split(':');
    const reply = await new Promise<string>((resolve, reject) => {
      const c = net.connect({ host, port: Number(port) }, () => c.write('ping'));
      c.on('data', (d) => {
        resolve(d.toString());
        c.destroy();
      });
      c.on('error', reject);
    });
    expect(reply).toBe('pong:ping');
    await expect(phone.tcpOpen('10.0.0.9', 80, { onData: noop, onClose: noop })).rejects.toThrow(
      /mạng nhà/,
    );
    lan.close();
  });

  it('drops tunnel connections while the phone is offline instead of throwing', async () => {
    const { phone } = setup();
    let open: Promise<unknown> | undefined;
    expect(() => {
      open = phone.tcpOpen('192.168.1.50', 80, { onData: noop, onClose: noop });
    }).not.toThrow();
    await expect(open).rejects.toMatchObject({ code: 'PHONE_OFFLINE' });
    const lan = new LanTunnel(phone, log);
    const [host, port] = (await lan.address('192.168.1.50')).split(':');
    const closed = await new Promise<boolean>((resolve) => {
      const c = net.connect({ host, port: Number(port) });
      c.on('close', () => resolve(true));
      c.on('error', noop);
    });
    expect(closed).toBe(true);
    lan.close();
  });
});
