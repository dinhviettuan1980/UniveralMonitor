import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Two credentials:
 *  - the long-lived API token (Authorization: Bearer …), held by web/iOS clients;
 *  - short-lived media tokens (?t=…) for places that cannot send headers:
 *    <img src> for MJPEG, <audio>/<video> src, and the browser WebSocket.
 * Media tokens are HMAC-signed with a key derived from the API token, so rotating
 * API_TOKEN revokes them all.
 */
export class Auth {
  private readonly apiToken: Buffer;
  private readonly mediaKey: Buffer;
  /** False when API_TOKEN is empty: every request is allowed. */
  readonly required: boolean;

  constructor(apiToken: string | undefined) {
    this.required = apiToken !== undefined;
    const secret = apiToken ?? randomBytes(32).toString('hex');
    this.apiToken = Buffer.from(secret);
    this.mediaKey = createHmac('sha256', secret).update('birdmonitor-media-token-v1').digest();
  }

  verifyApiToken(candidate: string | undefined): boolean {
    if (!this.required) return true;
    if (!candidate) return false;
    const c = Buffer.from(candidate);
    return c.length === this.apiToken.length && timingSafeEqual(c, this.apiToken);
  }

  issueMediaToken(ttlSec: number, now = Date.now()): { token: string; expiresAt: string } {
    const exp = Math.floor(now / 1000) + ttlSec;
    const sig = createHmac('sha256', this.mediaKey).update(String(exp)).digest('base64url');
    return { token: `${exp}.${sig}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  verifyMediaToken(token: string | undefined, now = Date.now()): boolean {
    if (!token) return false;
    const m = /^(\d{1,12})\.([\w-]{43})$/.exec(token);
    if (!m) return false;
    const exp = Number(m[1]);
    if (exp * 1000 < now) return false;
    const expected = createHmac('sha256', this.mediaKey).update(m[1]!).digest();
    const got = Buffer.from(m[2]!, 'base64url');
    return got.length === expected.length && timingSafeEqual(got, expected);
  }
}

export function bearerToken(header: string | undefined): string | undefined {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return m?.[1]?.trim();
}

/**
 * In-memory brute-force guard: too many failed authentications from one IP
 * locks that IP out for a while. Successful requests do not reset the counter,
 * so slow guessing interleaved with valid traffic is still bounded.
 */
export class FailedAuthLimiter {
  private readonly failures = new Map<
    string,
    { count: number; firstAt: number; blockedUntil?: number }
  >();

  constructor(
    private readonly maxFailures = 20,
    private readonly windowMs = 15 * 60_000,
    private readonly blockMs = 15 * 60_000,
  ) {}

  isBlocked(ip: string, now = Date.now()): boolean {
    const e = this.failures.get(ip);
    if (!e?.blockedUntil) return false;
    if (e.blockedUntil > now) return true;
    this.failures.delete(ip);
    return false;
  }

  recordFailure(ip: string, now = Date.now()): void {
    let e = this.failures.get(ip);
    if (!e || now - e.firstAt > this.windowMs) {
      e = { count: 0, firstAt: now };
      this.failures.set(ip, e);
    }
    e.count++;
    if (e.count >= this.maxFailures) e.blockedUntil = now + this.blockMs;
    if (this.failures.size > 10_000) this.prune(now);
  }

  private prune(now: number): void {
    for (const [ip, e] of this.failures) {
      if ((e.blockedUntil ?? e.firstAt + this.windowMs) < now) this.failures.delete(ip);
    }
  }
}
