/** Records a voice note from the phone's microphone. */
export interface Recording {
  blob: Blob;
  mime: string;
  duration: number;
}

export interface ActiveRecording {
  /** Stop and get the recording. */
  stop(): Promise<Recording>;
  /** Stop and throw the audio away. */
  cancel(): void;
}

const MAX_SECONDS = 300;

export const canRecord = () => typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);

export async function startRecording(onAutoStop?: () => void): Promise<ActiveRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t));
  // Speech needs little bitrate; this keeps a one-minute note near 250 kB.
  const rec = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32000 });
  const chunks: Blob[] = [];
  const started = performance.now();
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.start(1000);
  const release = () => stream.getTracks().forEach((t) => t.stop());
  const timer = setTimeout(() => onAutoStop?.(), MAX_SECONDS * 1000);

  return {
    stop: () =>
      new Promise<Recording>((resolve) => {
        clearTimeout(timer);
        rec.onstop = () => {
          release();
          const mime = (rec.mimeType || type || 'audio/webm').split(';')[0];
          resolve({ blob: new Blob(chunks, { type: mime }), mime, duration: (performance.now() - started) / 1000 });
        };
        rec.stop();
      }),
    cancel: () => {
      clearTimeout(timer);
      rec.onstop = release;
      if (rec.state !== 'inactive') rec.stop();
      else release();
    },
  };
}
