/**
 * Sends a large file to an open Google upload in pieces. A cut connection loses one piece, not the
 * whole file: the loop asks how much arrived, waits a little and carries on from there.
 * Kept free of browser calls so that it can be tested.
 */
export interface PieceAnswer { status: number; done: boolean; /** Next byte Google wants; -1 when it did not say. */ next: number }
export type SendPiece = (piece: Blob | null, at: number, total: number) => Promise<PieceAnswer>;

export const PIECE = 8 * 1024 * 1024;

export class PiecesError extends Error {
  constructor(message: string, readonly at: number, /** True when the open upload is no use any more and a new one is needed. */ readonly dead: boolean) { super(message); }
}

export async function sendInPieces(
  file: Blob, from: number, send: SendPiece,
  opts: { piece?: number; progress?: (share: number) => void; wait?: (ms: number) => Promise<void>; maxStumbles?: number } = {},
): Promise<void> {
  const size = opts.piece ?? PIECE;
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  let at = from, stumbles = 0;
  while (at < file.size) {
    opts.progress?.(at / file.size);
    const end = Math.min(file.size, at + size);
    let st = await send(file.slice(at, end), at, file.size).catch(() => null);
    if (!st || st.status >= 500) {
      // Several in a row with nothing getting through: leave it for the next try, which resumes.
      if (++stumbles > (opts.maxStumbles ?? 8)) throw new PiecesError('The upload to Google Drive was interrupted', at, false);
      await wait(1500 * stumbles);
      st = await send(null, 0, file.size).catch(() => null);
      if (!st || st.status >= 500) continue;
      if (st.done) return;
      if (st.status !== 308) throw new PiecesError(`Google Drive answered ${st.status}`, at, true);
      at = Math.max(0, st.next);
      continue;
    }
    if (st.done) return;
    if (st.status !== 308) throw new PiecesError(`Google Drive answered ${st.status}`, at, true);
    const next = st.next >= 0 ? st.next : end;
    if (next > at) stumbles = 0;
    at = next;
  }
  // Every byte was taken but Google has not said the file is whole: ask once more.
  const last = await send(null, 0, file.size).catch(() => null);
  if (!last?.done) throw new PiecesError('Google Drive did not confirm the file', at, false);
}
