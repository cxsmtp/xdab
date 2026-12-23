/**
 * Camera access. Phones expose each rear lens (main, ultra-wide, telephoto) as
 * a separate camera, so the app can switch between them to find the one that
 * sees most of the court from where the phone is standing.
 */
export interface CameraInfo {
  deviceId: string;
  label: string;
  /** Faces away from the user (or the phone does not say). Only these are tried automatically. */
  rear: boolean;
}

const KEY = 'xdab.camera';

export type Quality = 'fast' | 'sharp';
const QKEY = 'xdab.quality', ZKEY = 'xdab.zoom';
/** Fast: a smaller picture the phone can deliver and read more often. Sharp: full HD, fewer frames. */
export const quality = (): Quality => (localStorage.getItem(QKEY) === 'sharp' ? 'sharp' : 'fast');
export const setQuality = (q: Quality) => localStorage.setItem(QKEY, q);

export async function openCamera(deviceId?: string): Promise<MediaStream> {
  // A fast shuttle needs many frames a second more than it needs pixels; full HD is there for a far-off court.
  const size = quality() === 'sharp' ? { width: { ideal: 1920 }, height: { ideal: 1080 } } : { width: { ideal: 1280 }, height: { ideal: 720 } };
  const base = { ...size, frameRate: { ideal: 60 } };
  const want = deviceId ?? localStorage.getItem(KEY) ?? undefined;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: want ? { ...base, deviceId: { exact: want } } : { ...base, facingMode: { ideal: 'environment' } },
    });
  } catch (e) {
    // A remembered camera may no longer exist (different phone, browser reset).
    if (!want || deviceId) throw e;
    localStorage.removeItem(KEY);
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, facingMode: { ideal: 'environment' } } });
  }
  // The zoom chosen for this camera last time, or else as wide as the lens goes.
  const kept = Number(localStorage.getItem(`${ZKEY}.${currentCameraId(stream)}`));
  await setZoom(stream, kept > 0 ? kept : zoomRange(stream)?.min ?? 0, false);
  return stream;
}

/** How far this lens can zoom, if the browser lets the page set it. */
export function zoomRange(stream: MediaStream | null): { min: number; max: number; now: number } | null {
  const track = stream?.getVideoTracks()[0];
  const caps = (track?.getCapabilities?.() ?? {}) as { zoom?: { min: number; max: number } };
  if (!track || !caps.zoom || typeof caps.zoom.min !== 'number' || !(caps.zoom.max > caps.zoom.min)) return null;
  const now = (track.getSettings() as { zoom?: number }).zoom ?? caps.zoom.min;
  return { min: caps.zoom.min, max: caps.zoom.max, now };
}

export async function setZoom(stream: MediaStream | null, zoom: number, remember = true) {
  const r = zoomRange(stream);
  if (!r || !stream || !zoom) return;
  const z = Math.min(r.max, Math.max(r.min, zoom));
  await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: z } as MediaTrackConstraintSet] }).catch(() => {});
  if (remember) localStorage.setItem(`${ZKEY}.${currentCameraId(stream)}`, String(z));
}

export const currentCameraId = (stream: MediaStream | null) => stream?.getVideoTracks()[0]?.getSettings().deviceId ?? '';
export const hasRememberedCamera = () => !!localStorage.getItem(KEY);
export const rememberCamera = (deviceId: string) => { if (deviceId) localStorage.setItem(KEY, deviceId); };

/**
 * Every camera the phone reports, rear ones first. Nothing is hidden: which lens suits depends on where
 * the phone stands, so the choice is the user's. (Phones decide how many lenses a web page may see;
 * some show each lens, some only one rear camera whose zoom reaches the wide lens.)
 */
export async function listCameras(): Promise<CameraInfo[]> {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);
  const rear = (d: MediaDeviceInfo) => /back|rear|environment/i.test(d.label);
  const front = (d: MediaDeviceInfo) => /front|user|selfie/i.test(d.label);
  return [...all.filter(rear), ...all.filter((d) => !rear(d))].map((d, i) => ({
    deviceId: d.deviceId,
    label: `Camera ${i + 1}${rear(d) ? ' · back' : front(d) ? ' · front' : ''}${/wide/i.test(d.label) ? ' · wide' : /tele/i.test(d.label) ? ' · tele' : ''}`,
    rear: rear(d) || !front(d),
  }));
}
