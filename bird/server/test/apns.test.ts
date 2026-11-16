import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildAlertPayload, createProviderToken } from '../src/push/apns.js';

describe('buildAlertPayload', () => {
  it('builds a contact-call alert with actions and image', () => {
    const p = buildAlertPayload({
      title: 'Vẹt đang gọi bạn',
      body: 'Nhấn để trả lời',
      category: 'CONTACT_CALL',
      threadId: 'contact_call',
      imagePath: '/api/media/alerts/1.jpg',
      data: { alertId: '1' },
    });
    expect(p).toEqual({
      aps: {
        alert: { title: 'Vẹt đang gọi bạn', body: 'Nhấn để trả lời' },
        sound: 'default',
        'interruption-level': 'active',
        category: 'CONTACT_CALL',
        'thread-id': 'contact_call',
        'mutable-content': 1,
      },
      alertId: '1',
      imagePath: '/api/media/alerts/1.jpg',
    });
  });

  it('marks night fright as time-sensitive', () => {
    const p = buildAlertPayload({
      title: 't',
      body: 'b',
      timeSensitive: true,
      category: 'NIGHT_FRIGHT',
    });
    const aps = p.aps as Record<string, unknown>;
    expect(aps['interruption-level']).toBe('time-sensitive');
    expect(aps['relevance-score']).toBe(1);
    expect(aps['mutable-content']).toBeUndefined();
  });

  it('rejects payloads over 4 KB', () => {
    expect(() => buildAlertPayload({ title: 't', body: 'x'.repeat(5000) })).toThrow(/4096/);
  });
});

describe('createProviderToken', () => {
  it('produces a verifiable ES256 JWT', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const token = createProviderToken(privateKey, 'KEY123', 'TEAM456', 1_700_000_000);
    const [h, c, s] = token.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'KEY123',
    });
    expect(JSON.parse(Buffer.from(c!, 'base64url').toString())).toEqual({
      iss: 'TEAM456',
      iat: 1_700_000_000,
    });
    const sig = Buffer.from(s!, 'base64url');
    expect(sig.length).toBe(64); // raw r||s
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${c}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        sig,
      ),
    ).toBe(true);
  });
});
