import { describe, expect, it } from 'vitest';
import { MultipartJpegParser } from './mjpeg';

const enc = new TextEncoder();
const part = (body: number[]) =>
  new Uint8Array([
    ...enc.encode(
      `--birdmonitorframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n`,
    ),
    ...body,
    13,
    10,
  ]);

describe('MultipartJpegParser', () => {
  it('returns whole frames even when chunks split headers and bodies', () => {
    const stream = new Uint8Array([
      ...part([0xff, 0xd8, 1, 2, 0xff, 0xd9]),
      ...part([0xff, 0xd8, 9, 0xff, 0xd9]),
    ]);
    const p = new MultipartJpegParser();
    const frames = [stream.subarray(0, 20), stream.subarray(20, 70), stream.subarray(70)].flatMap(
      (c) => p.push(c),
    );
    expect(frames.map((f) => [...f])).toEqual([
      [0xff, 0xd8, 1, 2, 0xff, 0xd9],
      [0xff, 0xd8, 9, 0xff, 0xd9],
    ]);
  });
});
