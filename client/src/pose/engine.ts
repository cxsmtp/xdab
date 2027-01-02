import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { RawPose } from '@xdab/shared';
import type { Frame } from '../frame';
import type { Box, PlayerFinder } from './finder';

const CDN_MODEL = (name: string) =>
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${name}/float16/latest/pose_landmarker_${name}.task`;

/**
 * Wrapper around the on-device pose model. This is the only learned component
 * in the app: it turns pixels into body joints, entirely on the phone. All
 * interpretation of those joints is done by the explicit rules in analysis/.
 */
export class PoseEngine {
  private crop = document.createElement('canvas');
  private cctx = this.crop.getContext('2d')!;

  private constructor(private landmarker: PoseLandmarker) {}

  static async create(model: 'lite' | 'full', force?: 'GPU' | 'CPU'): Promise<PoseEngine> {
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
        // Each call looks at one zoomed-in window, so frames are treated as stills.
        runningMode: 'IMAGE',
        numPoses: 2,
        minPoseDetectionConfidence: 0.4,
        minPosePresenceConfidence: 0.4,
      });
    let landmarker: PoseLandmarker;
    try {
      landmarker = await make(force ?? 'GPU');
    } catch {
      landmarker = await make('CPU');
    }
    return new PoseEngine(landmarker);
  }

  /** Every player on the court in the current frame, in whole-frame coordinates. */
  detect(frame: Frame, finder: PlayerFinder): RawPose[] {
    return finder.find(frame.src, (src, box) => this.detectIn(src, box, frame.width, frame.height));
  }

  /** Runs the pose model on one window of the frame, enlarged so the player fills it. */
  private detectIn(src: CanvasImageSource, b: Box, W: number, H: number): RawPose[] {
    const sw = b.w * W, sh = b.h * H;
    if (sw < 8 || sh < 8) return [];
    const longest = Math.max(sw, sh);
    const scale = longest > 512 ? 512 / longest : Math.min(3, Math.max(1, 256 / longest));
    this.crop.width = Math.max(64, Math.round(sw * scale));
    this.crop.height = Math.max(64, Math.round(sh * scale));
    this.cctx.drawImage(src, b.x * W, b.y * H, sw, sh, 0, 0, this.crop.width, this.crop.height);
    const res = this.landmarker.detect(this.crop);
    return res.landmarks.map((image, i) => ({
      image: image.map((p) => ({ ...p, x: b.x + p.x * b.w, y: b.y + p.y * b.h })),
      world: res.worldLandmarks[i],
    }));
  }

  close() {
    this.landmarker.close();
  }
}
