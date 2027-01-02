/**
 * Notes (and their audio) recorded on this phone that have not reached the
 * server yet. Kept in IndexedDB because recordings are too large for
 * localStorage and must survive closing the app at a court with no signal.
 */
export interface PendingNote {
  id: string;
  sessionId: string;
  /** True when the session was recorded on this phone (so it may not be uploaded yet). */
  own: boolean;
  kind: 'audio' | 'text';
  role: 'coach' | 'player';
  text: string;
  duration: number;
  createdAt: string;
  blob?: Blob;
  mime?: string;
  metaSynced?: boolean;
}

let dbp: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('xdab', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('notes', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction('notes', mode).objectStore('notes'));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const savePendingNote = (n: PendingNote) => tx('readwrite', (s) => s.put(n)).then(() => undefined);
export const removePendingNote = (id: string) => tx('readwrite', (s) => s.delete(id)).then(() => undefined);
export const allPendingNotes = () => tx<PendingNote[]>('readonly', (s) => s.getAll()).catch(() => [] as PendingNote[]);
export const pendingNotesFor = async (sessionId: string) => (await allPendingNotes()).filter((n) => n.sessionId === sessionId);
