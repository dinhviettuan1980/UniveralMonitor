import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export interface FileInfo {
  path: string;
  size: number;
  mtimeMs: number;
}

export async function listFiles(dir: string, recursive = false): Promise<FileInfo[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: FileInfo[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (recursive) out.push(...(await listFiles(p, true)));
    } else if (e.isFile()) {
      const s = await stat(p).catch(() => undefined);
      if (s) out.push({ path: p, size: s.size, mtimeMs: s.mtimeMs });
    }
  }
  return out;
}

/**
 * Pure planning step: which files to delete so that nothing is older than
 * `maxAgeMs` and the total stays under `maxBytes` (oldest first). Files in
 * `protect` (e.g. the segment currently being written) are never selected.
 */
export function planRetention(
  files: FileInfo[],
  opts: { now: number; maxAgeMs?: number; maxBytes?: number; protect?: Set<string> },
): FileInfo[] {
  const protect = opts.protect ?? new Set<string>();
  const sorted = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
  const doomed = new Set<FileInfo>();
  if (opts.maxAgeMs !== undefined) {
    for (const f of sorted) {
      if (!protect.has(f.path) && opts.now - f.mtimeMs > opts.maxAgeMs) doomed.add(f);
    }
  }
  if (opts.maxBytes !== undefined) {
    let total = sorted.filter((f) => !doomed.has(f)).reduce((n, f) => n + f.size, 0);
    for (const f of sorted) {
      if (total <= opts.maxBytes) break;
      if (doomed.has(f) || protect.has(f.path)) continue;
      doomed.add(f);
      total -= f.size;
    }
  }
  return sorted.filter((f) => doomed.has(f));
}

export async function applyRetention(
  dir: string,
  opts: { maxAgeMs?: number; maxBytes?: number; protect?: Set<string>; recursive?: boolean },
): Promise<{ deleted: number; freedBytes: number }> {
  const files = await listFiles(dir, opts.recursive);
  const doomed = planRetention(files, { ...opts, now: Date.now() });
  let freed = 0;
  for (const f of doomed) {
    await rm(f.path, { force: true });
    freed += f.size;
  }
  if (opts.recursive) await removeEmptyDirs(dir);
  return { deleted: doomed.length, freedBytes: freed };
}

async function removeEmptyDirs(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    await removeEmptyDirs(p);
    if ((await readdir(p)).length === 0) await rm(p, { recursive: true, force: true });
  }
}

export async function dirSize(dir: string): Promise<number> {
  return (await listFiles(dir, true)).reduce((n, f) => n + f.size, 0);
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}
