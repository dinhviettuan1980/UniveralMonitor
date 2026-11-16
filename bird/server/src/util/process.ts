import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Logger } from '../logger.js';

export class CommandError extends Error {
  constructor(
    message: string,
    public readonly bin: string,
    public readonly args: readonly string[],
    public readonly exitCode: number | null,
    public readonly stderr: string,
    public readonly timedOut: boolean,
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

export interface RunOptions {
  timeoutMs: number;
  input?: Buffer | string;
  signal?: AbortSignal;
  /** Hard limit on captured stdout to protect memory (default 64 MiB). */
  maxStdoutBytes?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

/**
 * Run a short-lived command and capture its output. Rejects with CommandError on
 * non-zero exit, timeout or abort. Never uses a shell, so arguments are not
 * re-interpreted locally.
 */
export function runCommand(
  bin: string,
  args: readonly string[],
  opts: RunOptions,
): Promise<RunResult> {
  const maxStdout = opts.maxStdoutBytes ?? 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env ?? process.env,
      cwd: opts.cwd,
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    const err: Buffer[] = [];
    let timedOut = false;
    let overflow = false;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);

    const onAbort = () => child.kill('SIGKILL');
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout!.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxStdout) {
        overflow = true;
        child.kill('SIGKILL');
        return;
      }
      out.push(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      // stderr is diagnostic only; keep the tail to bound memory.
      err.push(chunk);
      if (err.length > 256) err.splice(0, err.length - 256);
    });
    child.on('error', (e) =>
      finish(() =>
        reject(
          new CommandError(`Không chạy được "${bin}": ${e.message}`, bin, args, null, '', false),
        ),
      ),
    );
    child.on('close', (code, signal) => {
      const stderr = Buffer.concat(err).toString('utf8').trim();
      finish(() => {
        if (timedOut) {
          reject(
            new CommandError(
              `"${bin} ${args.join(' ')}" quá thời gian ${opts.timeoutMs}ms`,
              bin,
              args,
              code,
              stderr,
              true,
            ),
          );
        } else if (overflow) {
          reject(
            new CommandError(`Output của "${bin}" vượt giới hạn`, bin, args, code, stderr, false),
          );
        } else if (opts.signal?.aborted) {
          reject(new CommandError(`"${bin}" bị huỷ`, bin, args, code, stderr, false));
        } else if (code !== 0) {
          reject(
            new CommandError(
              `"${bin} ${args.join(' ')}" thoát với mã ${code ?? signal}: ${stderr.slice(-500)}`,
              bin,
              args,
              code,
              stderr,
              false,
            ),
          );
        } else {
          resolve({ stdout: Buffer.concat(out), stderr, exitCode: 0 });
        }
      });
    });

    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();
  });
}

interface Tracked {
  child: ChildProcess;
  name: string;
  /** Graceful stop hook (e.g. write "q" to ffmpeg stdin so MP4 trailers are written). */
  gracefulStop?: (child: ChildProcess) => void;
}

/**
 * Registry of long-running child processes (ffmpeg pipelines, adb streams).
 * Guarantees that every tracked child is terminated on service shutdown, and as a
 * last resort on synchronous process exit.
 */
export class ProcessRegistry {
  private readonly children = new Set<Tracked>();
  private shuttingDown = false;

  constructor(private readonly log: Logger) {
    process.once('exit', () => {
      for (const t of this.children) {
        if (t.child.exitCode === null && t.child.signalCode === null) t.child.kill('SIGKILL');
      }
    });
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  get size(): number {
    return this.children.size;
  }

  spawn(
    name: string,
    bin: string,
    args: readonly string[],
    options: SpawnOptions & { gracefulStop?: (child: ChildProcess) => void } = {},
  ): ChildProcess {
    if (this.shuttingDown) throw new Error(`Refusing to spawn ${name}: shutting down`);
    const { gracefulStop, ...spawnOpts } = options;
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], ...spawnOpts });
    const tracked: Tracked = { child, name, gracefulStop };
    this.children.add(tracked);
    this.log.debug({ name, pid: child.pid, bin, args }, 'spawned child process');
    const cleanup = () => this.children.delete(tracked);
    child.once('exit', cleanup);
    child.once('error', (err) => {
      cleanup();
      this.log.error({ name, err: err.message }, 'child process error');
    });
    return child;
  }

  /** Stop one child: graceful hook first, SIGTERM, then SIGKILL after the grace period. */
  static async stop(
    child: ChildProcess,
    graceMs = 3000,
    gracefulStop?: (child: ChildProcess) => void,
  ): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      if (gracefulStop) gracefulStop(child);
      else child.kill('SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }, graceMs / 2);
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, graceMs);
    await exited;
    clearTimeout(timer);
    clearTimeout(killTimer);
  }

  async shutdown(graceMs = 5000): Promise<void> {
    this.shuttingDown = true;
    const all = [...this.children];
    if (all.length === 0) return;
    this.log.info({ count: all.length }, 'stopping child processes');
    await Promise.all(all.map((t) => ProcessRegistry.stop(t.child, graceMs, t.gracefulStop)));
  }
}

/** ffmpeg finalizes containers cleanly when it receives "q" on stdin. */
export function ffmpegGracefulStop(child: ChildProcess): void {
  if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
    child.stdin.write('q');
    child.stdin.end();
  } else {
    child.kill('SIGINT');
  }
}
