import { describe, expect, it } from 'vitest';
import { sendInPieces, PiecesError, type SendPiece } from '../src/pieces';

/** A stand-in for Google's resumable upload: keeps what it was sent and can drop connections. */
function fakeDrive(total: number, drop: (call: number) => 'before' | 'after' | null = () => null) {
  const got = new Uint8Array(total);
  let have = 0, calls = 0;
  const send: SendPiece = async (piece, at, size) => {
    const call = calls++;
    expect(size).toBe(total);
    const how = drop(call);
    if (how === 'before') throw new Error('connection lost');
    if (piece) {
      if (at !== have) return { status: 400, done: false, next: -1 };
      got.set(new Uint8Array(await piece.arrayBuffer()), at);
      have = at + piece.size;
    }
    if (how === 'after') throw new Error('connection lost');
    return have === total ? { status: 200, done: true, next: -1 } : { status: 308, done: false, next: have };
  };
  return { send, got, calls: () => calls };
}
const bytes = (n: number) => { const a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = (i * 7 + 3) & 255; return a; };
const opts = { piece: 1000, wait: async () => {} };

describe('sending a video to Drive in pieces', () => {
  it('sends the whole file in order', async () => {
    const data = bytes(4321), d = fakeDrive(4321);
    const seen: number[] = [];
    await sendInPieces(new Blob([data]), 0, d.send, { ...opts, progress: (p) => seen.push(p) });
    expect(d.got).toEqual(data);
    expect(d.calls()).toBe(5);
    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBeLessThan(1);
  });
  it('carries on after connections drop, whether or not the piece had arrived', async () => {
    const data = bytes(5000), d = fakeDrive(5000, (c) => (c === 1 ? 'before' : c === 4 ? 'after' : null));
    await sendInPieces(new Blob([data]), 0, d.send, opts);
    expect(d.got).toEqual(data);
  });
  it('picks up a file that was partly sent earlier', async () => {
    const data = bytes(3000), d = fakeDrive(3000);
    await d.send(new Blob([data.slice(0, 1000)]), 0, 3000);
    await sendInPieces(new Blob([data]), 1000, d.send, opts);
    expect(d.got).toEqual(data);
  });
  it('gives up after many drops in a row, saying how far it got', async () => {
    const d = fakeDrive(3000, (c) => (c >= 1 ? 'before' : null));
    const e = await sendInPieces(new Blob([bytes(3000)]), 0, d.send, opts).catch((x) => x);
    expect(e).toBeInstanceOf(PiecesError);
    expect(e.at).toBe(1000);
    expect(e.dead).toBe(false);
  });
  it('says the upload is dead when Google refuses it', async () => {
    const send: SendPiece = async () => ({ status: 404, done: false, next: -1 });
    const e = await sendInPieces(new Blob([bytes(100)]), 0, send, opts).catch((x) => x);
    expect(e.dead).toBe(true);
  });
});
