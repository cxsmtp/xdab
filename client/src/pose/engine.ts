import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { RawPose } from '@xdab/shared';

const CDN_MODEL = (name: string) =>
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${name}/float16/latest/pose_landmarker_${name}.task`;

/**
 * Wrapper around the on-device pose model. This is the only learned component
 * in the app: it turns pixels into body joints, entirely on the phone. All
 * interpretation of those joints is done by the explicit rules in analysis/.
 */
export class PoseEngine {
  private lastTs = 0;

  private constructor(private landmarker: PoseLandmarker) {}

  static async create(model: 'lite' | 'full', numPoses: number): Promise<PoseEngine> {
    const base = new URL('.', document.baseURI).href;
    const fileset = await FilesetResolver.forVisionTasks(`${base}mediapipe/wasm`);
    let modelAssetPath = `${base}models/pose_landmarker_${model}.task`;
    try {
      const head = await fetch(modelAssetPath, { method: 'HEAD' });
      if (!head.ok) throw new Error('missing');
    } catch {
      modelAssetPath = CDN_MODEL(model);
    }
    const make = (delegate: 'GPU' | 'CPU') =>
      PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: 'VIDEO',
        numPoses,
        minPoseDetectionConfidence: 0.4,
        minPosePresenceConfidence: 0.4,
        minTrackingConfidence: 0.4,
      });
    let landmarker: PoseLandmarker;
    try {
      landmarker = await make('GPU');
    } catch {
      landmarker = await make('CPU');
    }
    return new PoseEngine(landmarker);
  }

  detect(video: HTMLVideoElement): RawPose[] {
    // The model requires strictly increasing timestamps.
    const ts = Math.max(this.lastTs + 1, performance.now());
    this.lastTs = ts;
    const res = this.landmarker.detectForVideo(video, ts);
    return res.landmarks.map((image, i) => ({ image, world: res.worldLandmarks[i] }));
  }

  close() {
    this.landmarker.close();
  }
}
