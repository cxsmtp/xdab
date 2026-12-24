// Copies the MediaPipe WASM runtime out of node_modules and downloads the pose
// models into public/, so the app is fully self-hosted and works offline.
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmSrc = [root, join(root, '..')]
  .map((d) => join(d, 'node_modules/@mediapipe/tasks-vision/wasm'))
  .find((d) => existsSync(d));
const wasmDst = join(root, 'public/mediapipe/wasm');
const modelDst = join(root, 'public/models');

if (wasmSrc) {
  mkdirSync(wasmDst, { recursive: true });
  for (const f of readdirSync(wasmSrc)) {
    if (f.startsWith('vision_')) cpSync(join(wasmSrc, f), join(wasmDst, f));
  }
}

const MODELS = {
  'pose_landmarker_lite.task':
    'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task',
  'pose_landmarker_full.task':
    'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task',
};

mkdirSync(modelDst, { recursive: true });
for (const [name, url] of Object.entries(MODELS)) {
  const dst = join(modelDst, name);
  if (existsSync(dst)) continue;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    writeFileSync(dst, Buffer.from(await res.arrayBuffer()));
    console.log(`downloaded ${name}`);
  } catch (e) {
    console.warn(`could not download ${name} (${e.message}); the app will load it from the CDN at runtime`);
  }
}
