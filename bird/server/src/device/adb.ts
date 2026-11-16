import type { Logger } from '../logger.js';
import { backoffDelay, sleep } from '../util/backoff.js';
import { CommandError, runCommand } from '../util/process.js';
import { parseAdbConnect } from './adb-commands.js';

export class AdbError extends Error {
  constructor(
    message: string,
    public readonly kind: 'offline' | 'unauthorized' | 'timeout' | 'command' | 'missing_binary',
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'AdbError';
  }
}

export interface AdbOptions {
  bin: string;
  /** host:port for network devices, or a USB serial. */
  target: string;
  timeoutMs: number;
  log: Logger;
}

/**
 * Thin wrapper around the `adb` binary for one device. All calls go through
 * `adb -s <target>` so a second device plugged into the server never receives
 * commands by accident.
 */
export class Adb {
  private connecting: Promise<void> | undefined;
  private _connected = false;
  private _lastError: string | undefined;

  constructor(private readonly opts: AdbOptions) {}

  get target(): string {
    return this.opts.target;
  }
  get connected(): boolean {
    return this._connected;
  }
  get lastError(): string | undefined {
    return this._lastError;
  }

  private get isNetworkTarget(): boolean {
    return /:\d+$/.test(this.opts.target);
  }

  /** Run a raw adb command scoped to the target device. */
  async exec(args: string[], opts: { timeoutMs?: number; input?: Buffer } = {}): Promise<Buffer> {
    try {
      const { stdout } = await runCommand(this.opts.bin, ['-s', this.opts.target, ...args], {
        timeoutMs: opts.timeoutMs ?? this.opts.timeoutMs,
        input: opts.input,
      });
      return stdout;
    } catch (err) {
      throw this.translate(err, args);
    }
  }

  /** Run a device-side shell command (already quoted with adb-commands helpers). */
  async shell(command: string, opts: { timeoutMs?: number } = {}): Promise<string> {
    const started = Date.now();
    try {
      const out = (await this.exec(['shell', command], opts)).toString('utf8');
      this.opts.log.trace({ command, ms: Date.now() - started }, 'adb shell');
      this._connected = true;
      return out;
    } catch (err) {
      this.opts.log.debug({ command, err: (err as Error).message }, 'adb shell failed');
      throw err;
    }
  }

  /** Try each command variant in order; return the first successful output. */
  async shellFirst(variants: string[], accept?: (out: string) => boolean): Promise<string> {
    let lastErr: unknown;
    for (const v of variants) {
      try {
        const out = await this.shell(v);
        if (!accept || accept(out)) return out;
        lastErr = new AdbError(`Kết quả không hợp lệ cho "${v}": ${out.slice(0, 200)}`, 'command');
      } catch (err) {
        if (err instanceof AdbError && (err.kind === 'offline' || err.kind === 'unauthorized'))
          throw err;
        lastErr = err;
      }
    }
    throw lastErr;
  }

  async state(): Promise<string> {
    try {
      const { stdout } = await runCommand(this.opts.bin, ['-s', this.opts.target, 'get-state'], {
        timeoutMs: 5000,
      });
      return stdout.toString('utf8').trim();
    } catch (err) {
      if (err instanceof CommandError) {
        if (/unauthorized/i.test(err.stderr)) return 'unauthorized';
        if (/not found|offline/i.test(err.stderr)) return 'offline';
      }
      return 'offline';
    }
  }

  /** `adb connect host:port`. No-op for USB serial targets. */
  async connect(): Promise<void> {
    if (!this.isNetworkTarget) return;
    const { stdout } = await runCommand(this.opts.bin, ['connect', this.opts.target], {
      timeoutMs: 10_000,
    }).catch((err: unknown) => {
      throw this.translate(err, ['connect']);
    });
    const result = parseAdbConnect(stdout.toString('utf8'));
    if (!result.ok) throw new AdbError(`adb connect thất bại: ${result.message}`, 'offline');
  }

  async disconnect(): Promise<void> {
    if (!this.isNetworkTarget) return;
    await runCommand(this.opts.bin, ['disconnect', this.opts.target], { timeoutMs: 5000 }).catch(
      () => undefined,
    );
  }

  /**
   * Make sure the device is reachable, reconnecting with exponential backoff.
   * Concurrent callers share one reconnect attempt.
   */
  ensureConnected(maxAttempts = 5): Promise<void> {
    this.connecting ??= this.doEnsureConnected(maxAttempts).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async doEnsureConnected(maxAttempts: number): Promise<void> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const state = await this.state();
      if (state === 'device') {
        if (!this._connected) this.opts.log.info({ target: this.target }, 'ADB đã kết nối');
        this._connected = true;
        this._lastError = undefined;
        return;
      }
      if (state === 'unauthorized') {
        this._connected = false;
        this._lastError = 'Điện thoại chưa cho phép gỡ lỗi USB (unauthorized)';
        throw new AdbError(this._lastError, 'unauthorized');
      }
      try {
        // A stale "offline" entry blocks reconnection until removed.
        await this.disconnect();
        await this.connect();
      } catch (err) {
        this._lastError = (err as Error).message;
        if (err instanceof AdbError && err.kind === 'missing_binary') throw err;
      }
      const delay = backoffDelay(attempt, { initialMs: 1000, maxMs: 30_000 });
      this.opts.log[attempt === 0 && this._connected ? 'warn' : 'debug'](
        { target: this.target, attempt, delay },
        'ADB mất kết nối, thử lại',
      );
      await sleep(delay);
    }
    this._connected = false;
    throw new AdbError(
      `Không kết nối được ADB tới ${this.target}: ${this._lastError ?? 'offline'}`,
      'offline',
    );
  }

  markDisconnected(reason: string): void {
    this._connected = false;
    this._lastError = reason;
  }

  private translate(err: unknown, args: readonly string[]): Error {
    if (!(err instanceof CommandError)) return err as Error;
    if (err.exitCode === null && !err.timedOut && /ENOENT|Không chạy được/.test(err.message)) {
      return new AdbError(`Không tìm thấy binary adb ("${this.opts.bin}")`, 'missing_binary', {
        cause: err,
      });
    }
    if (err.timedOut) {
      return new AdbError(`adb ${args[0]} quá thời gian chờ`, 'timeout', { cause: err });
    }
    if (/device unauthorized/i.test(err.stderr)) {
      this.markDisconnected('unauthorized');
      return new AdbError('Điện thoại chưa cho phép gỡ lỗi (unauthorized)', 'unauthorized', {
        cause: err,
      });
    }
    if (/device .* not found|device offline|no devices|closed/i.test(err.stderr)) {
      this.markDisconnected(err.stderr);
      return new AdbError(`Thiết bị ${this.target} offline`, 'offline', { cause: err });
    }
    return new AdbError(err.message, 'command', { cause: err });
  }
}
