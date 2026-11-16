import type { Logger } from '../logger.js';

type Hook = { name: string; fn: () => Promise<void> | void; timeoutMs: number };

/**
 * Ordered shutdown: hooks run in reverse registration order (last started, first
 * stopped), each bounded by its own timeout so a hung dependency cannot block exit.
 */
export class Lifecycle {
  private readonly hooks: Hook[] = [];
  private stopping: Promise<void> | undefined;

  constructor(private readonly log: Logger) {}

  onShutdown(name: string, fn: Hook['fn'], timeoutMs = 5000): void {
    this.hooks.push({ name, fn, timeoutMs });
  }

  installSignalHandlers(): void {
    const handler = (signal: NodeJS.Signals) => {
      this.log.info({ signal }, 'Nhận tín hiệu dừng, đang tắt dịch vụ…');
      void this.shutdown().then(() => process.exit(0));
    };
    process.once('SIGTERM', handler);
    process.once('SIGINT', handler);
    process.on('unhandledRejection', (reason) => {
      this.log.error({ err: reason }, 'unhandled promise rejection');
    });
  }

  shutdown(): Promise<void> {
    this.stopping ??= this.runHooks();
    return this.stopping;
  }

  private async runHooks(): Promise<void> {
    for (const hook of [...this.hooks].reverse()) {
      const started = Date.now();
      try {
        await Promise.race([
          Promise.resolve().then(hook.fn),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('timeout')), hook.timeoutMs).unref(),
          ),
        ]);
        this.log.debug({ hook: hook.name, ms: Date.now() - started }, 'shutdown hook done');
      } catch (err) {
        this.log.warn({ hook: hook.name, err }, 'shutdown hook failed');
      }
    }
    this.log.info('Đã tắt dịch vụ');
    // Give pino a chance to flush async transports.
    await new Promise((r) => setTimeout(r, 100));
  }
}
