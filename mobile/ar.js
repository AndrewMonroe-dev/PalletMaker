/* Builds the iPhone AR file (.usdz) for one display. Loaded only when the AR button is tapped.

   Same library and exporter setting as the desktop's View in AR (three.js 0.160 USDZExporter
   with quickLookCompatible, see the desktop index.html for why 0.128 failed on a real iPhone),
   with three changes that suit the phone:
   1. Each box is five separate faces, so the front photo goes on the front, the side and back
      photos (when the desktop swatch has them) go on their own faces, and the top is a plain
      colour. USDZExporter allows one material per mesh, which is why the desktop export puts
      the front photo on every face.
   2. Every photo, material and face shape is created once and reused, and the exporter writes
      each one into the file once. Photos are shrunk to 512 px before export, which keeps the
      file small enough to open fast on a phone.
   3. Positions and sizes are built in metres directly (AR viewers use 1 unit = 1 metre), so
      nothing has to be rescaled after the fact. */

import * as THREE from 'three';
import { USDZExporter } from './vendor/three/examples/jsm/exporters/USDZExporter.js';
import { layoutDisplay } from './layout.js';

const IN = 0.0254; // inches to metres
const TEX_MAX = 512;

export async function buildUsdz(display, catalog) {
  const casesById = new Map(catalog.cases.map(c => [c.id, c]));
  const lay = layoutDisplay(display, casesById);
  if (!lay.boxes.length) throw new Error('This display has no cases in it yet.');

  const textures = new Map();  // image key -> Promise<Texture|null>
  const materials = new Map(); // key -> Material
  const geometries = new Map(); // "w x h" in metres -> PlaneGeometry

  function texture(key) {
    if (!key || !catalog.images[key]) return Promise.resolve(null);
    if (!textures.has(key)) textures.set(key, loadTexture(catalog.images[key]));
    return textures.get(key);
  }

  async function material(imageKey, flatColor) {
    const tex = await texture(imageKey);
    const key = tex ? 'img:' + imageKey : 'col:' + flatColor;
    if (!materials.has(key)) {
      materials.set(key, tex
        // colour stays white: the exporter multiplies the photo by it
        ? new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, roughness: 0.85, metalness: 0 })
        : new THREE.MeshStandardMaterial({ color: flatColor, roughness: 0.85, metalness: 0 }));
    }
    return materials.get(key);
  }

  function plane(w, h) {
    const key = w.toFixed(5) + 'x' + h.toFixed(5);
    if (!geometries.has(key)) geometries.set(key, new THREE.PlaneGeometry(w, h));
    return geometries.get(key);
  }

  const scene = new THREE.Scene();

  function addFace(geo, mat, x, y, z, rotX, rotY) {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rotX, rotY, 0);
    scene.add(m);
  }

  // No pallet: product stands straight on the floor (Andrew, 2026-11-27).
  for (const b of lay.boxes) {
    const c = b.c; // photos and colour; size comes from the box (a case or a Bota unit)
    const w = b.w * IN, h = b.h * IN, d = b.d * IN;
    const x = b.x * IN, y = b.y * IN, z = b.z * IN;
    const [front, side, back, flat] = await Promise.all([
      material(c.front, c.color),
      material(c.side, c.color),
      material(c.back, c.color),
      material(null, c.color)
    ]);
    addFace(plane(w, h), front, x, y, z + d / 2, 0, 0);               // front, faces +z
    addFace(plane(w, h), back, x, y, z - d / 2, 0, Math.PI);          // back
    addFace(plane(d, h), side, x + w / 2, y, z, 0, Math.PI / 2);      // right side
    addFace(plane(d, h), side, x - w / 2, y, z, 0, -Math.PI / 2);     // left side
    addFace(plane(w, d), flat, x, y + h / 2, z, -Math.PI / 2, 0);     // top
  }

  // POS sign: one upright face, transparent where the PNG is (same material as the desktop's
  // image panels). Shrunk to 1024 px, not 512, because a sign has text that has to stay readable.
  if (lay.sign) {
    const s = lay.sign;
    const tex = await loadTexture(display.pos.dataUrl, 1024);
    if (tex) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, transparent: true, roughness: 0.85, metalness: 0 });
      addFace(new THREE.PlaneGeometry(s.w * IN, s.h * IN), mat, s.x * IN, s.y * IN, s.z * IN, 0, 0);
    }
  }

  // The exporter reads each mesh's world matrix, which is only filled in by a render or this.
  scene.updateMatrixWorld(true);

  const data = await new USDZExporter().parse(scene, { quickLookCompatible: true });
  return new Blob([data], { type: 'model/vnd.usdz+zip' });
}

// Decodes a stored photo and shrinks it onto a canvas, which the exporter accepts as-is.
function loadTexture(dataUrl, max = TEX_MAX) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * s));
        canvas.height = Math.max(1, Math.round(img.height * s));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace; // written as sRGB, else colours look washed out
        resolve(tex);
      } catch (e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}
