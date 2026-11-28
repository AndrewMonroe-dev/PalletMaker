/* 3D pictures for the Displays screen (Andrew 2026-11-28, picked over a flat front view): each display
   seen from the front, a little to the right and above, built from the same model as the AR file
   (ar.js buildScene, so photos, Bota units, POS sign and seam lines all match), minus the totals sign.

   One WebGL renderer, off screen, draws every picture in turn and each result is copied onto the
   card's own canvas. Finished pictures are kept per display and only redrawn when that display, the
   catalog or the card size changes, so going back to the Displays screen is instant. */

import * as THREE from 'three';
import { buildScene } from './ar.js';

const VIEW_DIR = new THREE.Vector3(0.6, 0.45, 1).normalize(); // from the display toward the camera
const FOV = 28;            // degrees, vertical. Narrow, so the display is not distorted.
const FIT_MARGIN = 1.08;   // a little room round the display
const BG = '#23262e';      // card picture background, same as the app's panels
const FLOOR = '#2e323b';

let renderer = null;
let cache = null;          // photos, materials and shapes shared by all pictures of one catalog
let cacheCatalog = null;   // catalog.loadedAt the cache belongs to
const done = new Map();    // display id -> { key, bitmap }
let queue = Promise.resolve();

// Draws display d onto canvas (2D) at its current size. Safe to call again before it finishes:
// pictures are drawn one at a time, in order.
export function drawThumb(canvas, d, catalog) {
  const job = queue.then(() => draw(canvas, d, catalog)).catch(() => fail(canvas));
  queue = job;
  return job;
}

async function draw(canvas, d, catalog) {
  const ratio = Math.min(3, window.devicePixelRatio || 1);
  const W = Math.round((canvas.clientWidth || 160) * ratio);
  const H = Math.round(W * 4 / 3);
  canvas.width = W;
  canvas.height = H;

  if (cacheCatalog !== catalog.loadedAt) {
    if (cache) for (const m of cache.materials.values()) { if (m.map) m.map.dispose(); m.dispose(); }
    cache = { textures: new Map(), materials: new Map(), geometries: new Map() };
    cacheCatalog = catalog.loadedAt;
    done.clear();
  }
  const key = [catalog.loadedAt, d.updatedAt, W, H].join('|');
  const hit = done.get(d.id);
  if (hit && hit.key === key) { canvas.getContext('2d').drawImage(hit.bitmap, 0, 0); return; }

  const { scene, lay } = await buildScene(d, catalog, { cache });
  const g = canvas.getContext('2d');
  if (!lay.boxes.length) {
    g.fillStyle = BG;
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#9aa0ac';
    g.font = `${Math.round(W / 10)}px -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('Empty', W / 2, H / 2);
    return;
  }

  if (!renderer) {
    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
  }
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);

  scene.background = new THREE.Color(BG);
  scene.add(new THREE.AmbientLight(0xffffff, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.position.set(0.8, 1.6, 1.4); // front, right and above, so the side reads darker than the front
  scene.add(sun);

  const box = new THREE.Box3().setFromObject(scene);
  const size = box.getSize(new THREE.Vector3());
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(size.x + 0.6, size.z + 0.6),
    new THREE.MeshBasicMaterial({ color: FLOOR }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set((box.min.x + box.max.x) / 2, -0.001, (box.min.z + box.max.z) / 2);
  scene.add(floor);

  const camera = fitCamera(box, W / H);
  renderer.render(scene, camera);

  const bitmap = document.createElement('canvas');
  bitmap.width = W;
  bitmap.height = H;
  bitmap.getContext('2d').drawImage(renderer.domElement, 0, 0);
  done.set(d.id, { key, bitmap });
  g.drawImage(bitmap, 0, 0);

  // free what only this picture used (floor, POS sign), keep the shared photos and shapes
  const shared = new Set([...cache.materials.values(), ...cache.geometries.values()]);
  scene.traverse((o) => {
    if (!o.isMesh) return;
    if (!shared.has(o.geometry)) o.geometry.dispose();
    if (!shared.has(o.material)) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
  });
}

// Camera on VIEW_DIR from the display's centre, pulled back just far enough that every corner of the
// display fits the picture.
function fitCamera(box, aspect) {
  const camera = new THREE.PerspectiveCamera(FOV, aspect, 0.01, 100);
  const centre = box.getCenter(new THREE.Vector3());
  const back = VIEW_DIR.clone();
  const right = new THREE.Vector3(0, 1, 0).cross(back).normalize();
  const up = back.clone().cross(right).normalize();
  const tanV = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
  const tanH = tanV * aspect;
  let dist = 0;
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(centre);
    const depth = p.dot(back);
    dist = Math.max(dist, depth + Math.abs(p.dot(right)) / tanH, depth + Math.abs(p.dot(up)) / tanV);
  }
  camera.position.copy(centre).addScaledVector(back, dist * FIT_MARGIN);
  camera.lookAt(centre);
  return camera;
}

function fail(canvas) {
  const g = canvas.getContext('2d');
  g.fillStyle = BG;
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#9aa0ac';
  g.font = `${Math.round(canvas.width / 14)}px -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('No picture', canvas.width / 2, canvas.height / 2);
}
