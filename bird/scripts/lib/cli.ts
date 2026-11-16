/** Tiny terminal helpers shared by setup-device and doctor (no dependencies). */
import { spawn } from 'node:child_process';

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  blue: wrap(34),
  dim: wrap(2),
  bold: wrap(1),
};

export const OK = c.green('✓');
export const FAIL = c.red('✗');
export const WARN = c.yellow('!');
export const SKIP = c.dim('–');

export function heading(title: string): void {
  console.log(`\n${c.bold(c.blue(`▸ ${title}`))}`);
}

export function line(mark: string, text: string, detail?: string): void {
  console.log(`  ${mark} ${text}${detail ? c.dim(`  ${detail}`) : ''}`);
}

export function table(rows: [string, string][]): void {
  const w = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) console.log(`  ${c.dim(k.padEnd(w))}  ${v}`);
}

export class Abort extends Error {}

export function fail(message: string, hints: string[] = []): never {
  console.log(`\n${FAIL} ${c.bold(message)}`);
  for (const h of hints) console.log(`    ${h}`);
  throw new Abort(message);
}

export interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command without a shell; never throws (callers inspect the exit code). */
export function exec(bin: string, args: string[], timeoutMs = 20_000): Promise<Exec> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=', 2);
    if (v !== undefined) out[k!] = v;
    else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) out[k!] = argv[++i]!;
    else out[k!] = true;
  }
  return out;
}
