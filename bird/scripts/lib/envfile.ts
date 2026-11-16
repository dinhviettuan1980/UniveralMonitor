import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Update KEY=value lines in a .env file while preserving comments, ordering and
 * every value the user already filled in. Only keys that are missing or empty
 * are written, unless `force` lists them explicitly.
 */
export function mergeEnv(
  text: string,
  values: Record<string, string>,
  force: string[] = [],
): { text: string; changed: string[]; kept: string[] } {
  const lines = text.split('\n');
  const changed: string[] = [];
  const kept: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const key = m[1]!;
    if (!(key in values)) continue;
    seen.add(key);
    const current = m[2]!.trim();
    if (current !== '' && !force.includes(key)) {
      kept.push(key);
      continue;
    }
    if (current !== values[key]) {
      lines[i] = `${key}=${values[key]}`;
      changed.push(key);
    }
  }
  const missing = Object.keys(values).filter((k) => !seen.has(k));
  if (missing.length) {
    if (lines[lines.length - 1] !== '') lines.push('');
    lines.push('# --- Thêm bởi setup-device ---');
    for (const k of missing) {
      lines.push(`${k}=${values[k]}`);
      changed.push(k);
    }
    lines.push('');
  }
  return { text: lines.join('\n'), changed, kept };
}

export function readEnvValue(text: string, key: string): string | undefined {
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(line);
    if (m && m[1] === key) return m[2]!.trim() || undefined;
  }
  return undefined;
}

export function loadEnvText(path: string, templatePath: string): string {
  if (existsSync(path)) return readFileSync(path, 'utf8');
  if (existsSync(templatePath)) return readFileSync(templatePath, 'utf8');
  return '';
}

export function saveEnvText(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
}
