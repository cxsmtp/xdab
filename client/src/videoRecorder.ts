/**
 * Records the session's video (with the hall sound) on the phone, so it can be
 * downloaded with the data afterwards. Recordings stay on this phone only; the
 * newest few are kept and older ones are dropped to save space.
 */
const KEEP = 4;

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('xdab-video', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('videos', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

interface Stored { id: string; at: number; type: string; blob: Blob }

async function store(id: string, blob: Blob) {
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const tx = d.transaction('videos', 'readwrite');
    const os = tx.objectStore('videos');
    os.put({ id, at: Date.now(), type: blob.type, blob } satisfies Stored);
    const all = os.getAll();
    all.onsuccess = () => {
      // The picture of a session lives beside its video and goes when the video goes.
      const videos = (all.result as Stored[]).filter((x) => !x.id.endsWith(':map')).sort((a, b) => b.at - a.at);
      const keep = new Set(videos.slice(0, KEEP).map((x) => x.id));
      const old = (all.result as Stored[]).filter((x) => !keep.has(x.id.replace(/:map$/, '')) && x.id !== id);
      old.forEach((o) => os.delete(o.id));
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadRecording(id: string): Promise<Blob | null> {
  try {
    const d = await db();
    return await new Promise((resolve) => {
      const req = d.transaction('videos').objectStore('videos').get(id);
      req.onsuccess = () => resolve((req.result as Stored | undefined)?.blob ?? null);
      req.onerror = () => resolve(null);
    });
  } catch { return null; }
}

/** The picture of where the shuttle went, kept with the session's video. */
export const saveMap = (id: string, picture: Blob) => store(`${id}:map`, picture).catch(() => {});
export const loadMap = (id: string) => loadRecording(`${id}:map`);

export interface Recording {
  readonly active: boolean;
  /** Stops and saves; resolves once the video is stored on the phone. */
  stop(): Promise<void>;
}

export function startRecording(id: string, video: MediaStream | null, audio: MediaStream | null): Recording {
  const none: Recording = { active: false, stop: async () => {} };
  if (!video || typeof MediaRecorder === 'undefined') return none;
  // The camera runs at up to 60 pictures a second for the shuttle search. Saving all of them would keep the
  // phone's processor busy encoding, so the saved video gets its own copy of the feed at 24 a second, 720p at most.
  const copy = video.getVideoTracks().map((t) => t.clone());
  for (const t of copy) {
    const st = t.getSettings(), tall = (st.height ?? 0) > (st.width ?? 0);
    void t.applyConstraints({ frameRate: { max: 24 }, ...(tall ? { width: { max: 720 } } : { height: { max: 720 } }) }).catch(() => {});
  }
  const tracks = [...copy, ...(audio?.getAudioTracks() ?? [])];
  const type = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  let rec: MediaRecorder;
  try {
    rec = new MediaRecorder(new MediaStream(tracks), { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 4_000_000 });
  } catch { copy.forEach((t) => t.stop()); return none; }
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise<void>((resolve) => {
    rec.onstop = () => { copy.forEach((t) => t.stop()); void store(id, new Blob(chunks, { type: rec.mimeType || 'video/webm' })).then(resolve, () => resolve()); };
  });
  try { rec.start(2000); } catch { copy.forEach((t) => t.stop()); return none; }
  return {
    active: true,
    stop() { if (rec.state !== 'inactive') rec.stop(); return done; },
  };
}
