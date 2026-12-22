/**
 * Camera access. Phones expose each rear lens (main, ultra-wide, telephoto) as
 * a separate camera, so the app can switch between them to find the one that
 * sees most of the court from where the phone is standing.
 */
export interface CameraInfo {
  deviceId: string;
  label: string;
}

const KEY = 'xdab.camera';

export async function openCamera(deviceId?: string): Promise<MediaStream> {
  // Full HD: far players and the shuttle are only a few pixels across, so resolution matters more than anything.
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } };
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
  await zoomOut(stream);
  return stream;
}

/** Use the widest field of view the lens offers. */
async function zoomOut(stream: MediaStream) {
  const track = stream.getVideoTracks()[0];
  const caps = (track.getCapabilities?.() ?? {}) as { zoom?: { min: number } };
  if (caps.zoom && typeof caps.zoom.min === 'number') {
    await track.applyConstraints({ advanced: [{ zoom: caps.zoom.min } as MediaTrackConstraintSet] }).catch(() => {});
  }
}

export const currentCameraId = (stream: MediaStream | null) => stream?.getVideoTracks()[0]?.getSettings().deviceId ?? '';
export const hasRememberedCamera = () => !!localStorage.getItem(KEY);
export const rememberCamera = (deviceId: string) => { if (deviceId) localStorage.setItem(KEY, deviceId); };

/** Rear cameras on this device (all cameras when the browser doesn't say which way they face). */
export async function listCameras(): Promise<CameraInfo[]> {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);
  const rear = all.filter((d) => /back|rear|environment/i.test(d.label));
  return (rear.length ? rear : all).map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));
}
