/* Builds the iPhone AR file (.usdz) for one display, and the same 3D model for the pictures on the
   Displays screen (buildScene, used by thumb.js).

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
import { layoutDisplay, orderLines, orderTotals } from './layout.js';
import { isDesktop, desktopOrderLines } from './desktop.js';

const IN = 0.0254; // inches to metres
const TEX_MAX = 512;
const SIGN_SPLIT = 0.04;   // inches between the two back-to-back POS signs on a two-sided display

// Totals sign (Andrew 2026-11-27): total cases, store cost and store profit on a small sign on the
// floor at the front of the display, leaning back so it reads from standing height. It is part
// of the model, so it shows in AR, in Object view and in a saved or sent file. (Quick Look's own
// banner, set through the link, did not show on his iPhone, likely because the file opens from
// an in-memory blob link, so it was dropped.)
const SIGN_H = 6;          // inches, along the sign
const SIGN_MIN_W = 18;     // inches, never narrower than this
const SIGN_LEAN = 55 * Math.PI / 180; // leaning back from upright
const SIGN_GAP = 1;        // inches between the sign's top edge and the display's front
const SIGN_PX = 256;       // canvas pixels per SIGN_H, text stays sharp

// Seam lines (Andrew 2026-11-28): faces with no photo used to be one flat colour, so stacked cases
// ran together into solid columns. Each such face now has a thin darker line round its edge, so
// where two cases touch the two lines meet and show the seam (about 0.25 in wide in all).
const EDGE_IN = 0.12;      // line width in inches on each face
const EDGE_DARK = 0.35;    // line colour = the case colour times this in linear light (about 60% as bright on screen)
const EDGE_PX_PER_IN = 24; // canvas resolution, lowered for big faces to stay within EDGE_MAX_PX
const EDGE_MAX_PX = 512;

export async function buildUsdz(display, catalog) {
  const { scene, lay } = await buildScene(display, catalog, { totals: true });
  if (!lay.boxes.length) throw new Error('This display has no cases in it yet.');

  // The exporter reads each mesh's world matrix, which is only filled in by a render or this.
  scene.updateMatrixWorld(true);

  const data = await new USDZExporter().parse(scene, { quickLookCompatible: true });
  return new Blob([data], { type: 'model/vnd.usdz+zip' });
}

/* A display "from desktop" (desktop.js) arrives already placed: its boxes carry their own photos,
   colour and turn `a`, and it may have image panels. Shaped here like layoutDisplay's result. */
function desktopLayout(d) {
  return { boxes: d.boxes, sign: null, panels: d.panels || [], width: d.width, depth: d.depth, height: d.height };
}

/* The display as a three.js scene in metres, shared by the AR file and the 3D pictures on the
   Displays screen (thumb.js). `totals` adds the totals sign (AR only). `cache` lets the pictures
   reuse photos, materials and shapes across displays: { textures, materials, geometries } Maps. */
export async function buildScene(display, catalog, { totals = false, cache = null } = {}) {
  const casesById = new Map(catalog.cases.map(c => [c.id, c]));
  const desk = isDesktop(display);
  const lay = desk ? desktopLayout(display) : layoutDisplay(display, casesById);

  const textures = cache ? cache.textures : new Map();     // image key -> Promise<Texture|null>
  const materials = cache ? cache.materials : new Map();   // key -> Material
  const geometries = cache ? cache.geometries : new Map(); // "w x h" in metres -> PlaneGeometry

  function texture(key) {
    if (!key || !catalog.images[key]) return Promise.resolve(null);
    if (!textures.has(key)) textures.set(key, loadTexture(catalog.images[key]));
    return textures.get(key);
  }

  // wIn x hIn is the face size in inches. A face with no photo gets a plain colour with a thin
  // seam line round its edge (see EDGE_* below), made once per colour and face size.
  async function material(imageKey, flatColor, wIn, hIn) {
    const tex = await texture(imageKey);
    const key = tex ? 'img:' + imageKey : 'col:' + flatColor + ':' + wIn.toFixed(3) + 'x' + hIn.toFixed(3);
    if (!materials.has(key)) {
      let map = tex;
      if (!map) {
        map = new THREE.CanvasTexture(edgeCanvas(flatColor, wIn, hIn));
        map.colorSpace = THREE.SRGBColorSpace;
      }
      // colour stays white: the exporter multiplies the picture by it
      materials.set(key, new THREE.MeshStandardMaterial({ color: 0xffffff, map, roughness: 0.85, metalness: 0 }));
    }
    return materials.get(key);
  }

  function plane(w, h) {
    const key = w.toFixed(5) + 'x' + h.toFixed(5);
    if (!geometries.has(key)) geometries.set(key, new THREE.PlaneGeometry(w, h));
    return geometries.get(key);
  }

  const scene = new THREE.Scene();

  function addFace(geo, mat, x, y, z, rotX, rotY, parent = scene) {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rotX, rotY, 0);
    parent.add(m);
  }

  // A turned box or panel (desktop displays): its faces go in a group placed and turned as a whole.
  // The exporter writes each face with its world position, so the group needs no entry of its own.
  function turned(x, y, z, a) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = a;
    scene.add(g);
    return g;
  }

  // No pallet: product stands straight on the floor (Andrew, 2026-11-27).
  for (const b of lay.boxes) {
    // photos and colour: a phone box takes them from its catalog case, a desktop box carries its own.
    // Size always comes from the box (a case, a Bota unit or a desktop loose unit).
    const c = b.c || b;
    const w = b.w * IN, h = b.h * IN, d = b.d * IN;
    let x = b.x * IN, y = b.y * IN, z = b.z * IN;
    let parent = scene;
    if (b.a) { parent = turned(x, y, z, b.a); x = 0; y = 0; z = 0; }
    const [front, side, back, flat] = await Promise.all([
      material(c.front, c.color, b.w, b.h),
      material(c.side, c.color, b.d, b.h),
      material(c.back, c.color, b.w, b.h),
      material(null, c.color, b.w, b.d)
    ]);
    // a row that faces the back (b.flip) shows its front photo to the back. Turning a box half round
    // swaps the two sides too, but both carry the same photo, so only front and back change.
    const [toFront, toBack] = b.flip ? [back, front] : [front, back];
    addFace(plane(w, h), toFront, x, y, z + d / 2, 0, 0, parent);             // front, faces +z
    addFace(plane(w, h), toBack, x, y, z - d / 2, 0, Math.PI, parent);        // back
    addFace(plane(d, h), side, x + w / 2, y, z, 0, Math.PI / 2, parent);      // right side
    addFace(plane(d, h), side, x - w / 2, y, z, 0, -Math.PI / 2, parent);     // left side
    addFace(plane(w, d), flat, x, y + h / 2, z, -Math.PI / 2, 0, parent);     // top
  }

  // Desktop image panels: upright pictures, cut out where the PNG is clear (same alphaTest fix as the
  // POS sign below) and drawn as two one-sided faces back to back so they read from both sides.
  for (const p of lay.panels || []) {
    const tex = await loadTexture(p.dataUrl, 1024, p.flipH, p.flipV);
    if (!tex) continue;
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, alphaTest: 0.5, roughness: 0.85, metalness: 0 });
    const geo = new THREE.PlaneGeometry(p.w * IN, p.h * IN);
    const g = turned(p.x * IN, p.y * IN, p.z * IN, p.a);
    addFace(geo, mat, 0, 0, (SIGN_SPLIT / 2) * IN, 0, 0, g);
    addFace(geo, mat, 0, 0, -(SIGN_SPLIT / 2) * IN, 0, Math.PI, g);
  }

  // POS sign: one upright face, see-through where the PNG is clear. Shrunk to 1024 px, not 512,
  // because a sign has text that has to stay readable.
  // Cut-out (alphaTest), not blended (transparent): with `transparent` the exporter writes the
  // opacity link plus a fixed opacity of 1, and Quick Look showed the clear parts as a dark grey box
  // (Andrew 2026-11-28). alphaTest also writes opacityThreshold, which Quick Look honours: under half
  // solid is cut away, the rest is drawn solid.
  if (lay.sign) {
    const s = lay.sign;
    const tex = await loadTexture(display.pos.dataUrl, 1024);
    if (tex) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, alphaTest: 0.5, roughness: 0.85, metalness: 0 });
      const geo = new THREE.PlaneGeometry(s.w * IN, s.h * IN);
      if (s.twoSided) {
        // Two-sided display: two one-sided signs back to back, SIGN_SPLIT apart, so each side reads
        // the right way round. Faces are one-sided in the file, so neither shows through the other.
        addFace(geo, mat, s.x * IN, s.y * IN, (s.z + SIGN_SPLIT / 2) * IN, 0, 0);
        addFace(geo, mat, s.x * IN, s.y * IN, (s.z - SIGN_SPLIT / 2) * IN, 0, Math.PI);
      } else {
        addFace(geo, mat, s.x * IN, s.y * IN, s.z * IN, 0, 0);
      }
    }
  }

  // Totals sign, see SIGN_* above. Bottom edge on the floor, top edge SIGN_GAP in front of the display.
  if (totals && lay.boxes.length) {
    const t = orderTotals(desk ? desktopOrderLines(display) : orderLines(display, casesById), display);
    const w = Math.max(SIGN_MIN_W, lay.width);
    const tex = totalsTexture(t, w);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, roughness: 0.9, metalness: 0 });
    const zBottom = lay.depth / 2 + SIGN_GAP + SIGN_H * Math.sin(SIGN_LEAN);
    const y = (SIGN_H / 2) * Math.cos(SIGN_LEAN);
    const z = zBottom - (SIGN_H / 2) * Math.sin(SIGN_LEAN);
    // negative x rotation leans the top back toward the display and turns the face up to the viewer
    addFace(new THREE.PlaneGeometry(w * IN, SIGN_H * IN), mat, 0, y * IN, z * IN, -SIGN_LEAN, 0);
  }

  return { scene, lay };
}

// Decodes a stored photo and shrinks it onto a canvas, which the exporter accepts as-is. flipH and
// flipV mirror it on the canvas (desktop image panels), so no texture repeat or offset reaches the file.
function loadTexture(dataUrl, max = TEX_MAX, flipH = false, flipV = false) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * s));
        canvas.height = Math.max(1, Math.round(img.height * s));
        const g = canvas.getContext('2d');
        g.translate(flipH ? canvas.width : 0, flipV ? canvas.height : 0);
        g.scale(flipH ? -1 : 1, flipV ? -1 : 1);
        g.drawImage(img, 0, 0, canvas.width, canvas.height);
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

// A plain face: the case colour with a darker line EDGE_IN wide round the edge. The canvas keeps the
// face's own shape so the line is the same width on every side and on every case size.
export function edgeCanvas(color, wIn, hIn) {
  const ppi = Math.min(EDGE_PX_PER_IN, EDGE_MAX_PX / Math.max(wIn, hIn));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(8, Math.round(wIn * ppi));
  canvas.height = Math.max(8, Math.round(hIn * ppi));
  const base = new THREE.Color(color || '#888888');
  const g = canvas.getContext('2d');
  g.fillStyle = base.getStyle();
  g.fillRect(0, 0, canvas.width, canvas.height);
  const line = Math.max(2, Math.round(EDGE_IN * ppi));
  g.strokeStyle = base.clone().multiplyScalar(EDGE_DARK).getStyle();
  g.lineWidth = line;
  g.strokeRect(line / 2, line / 2, canvas.width - line, canvas.height - line);
  return canvas;
}

// Draws the totals sign: total cases on top, store cost and store profit below, white and green on
// dark. Canvas keeps the sign's own shape (w x SIGN_H inches), capped at 2048 px wide.
function totalsTexture(t, wIn) {
  const money = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const canvas = document.createElement('canvas');
  canvas.height = SIGN_PX;
  canvas.width = Math.min(2048, Math.round(SIGN_PX * wIn / SIGN_H));
  const g = canvas.getContext('2d');
  g.fillStyle = '#14161a';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.strokeStyle = '#e6b422';
  g.lineWidth = 6;
  g.strokeRect(3, 3, canvas.width - 6, canvas.height - 6);

  const font = (px, weight) => `${weight} ${px}px -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
  // shrink a line's font until it fits the sign's width
  const fit = (text, px, weight) => {
    let size = px;
    g.font = font(size, weight);
    while (size > 12 && g.measureText(text).width > canvas.width * 0.92) { size -= 2; g.font = font(size, weight); }
    return size;
  };

  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const cx = canvas.width / 2;
  const top = `${t.cases} case${t.cases === 1 ? '' : 's'}`;
  g.fillStyle = '#ffffff';
  fit(top, 96, 700);
  g.fillText(top, cx, canvas.height * 0.33);

  if (t.retail > 0) {
    const cost = `Cost ${money(t.cost)}`;
    const profit = `Profit ${money(t.profit)}`;
    const gap = '     ';
    const size = fit(cost + gap + profit, 72, 600);
    g.font = font(size, 600);
    const wCost = g.measureText(cost + gap).width;
    const wAll = wCost + g.measureText(profit).width;
    g.textAlign = 'left';
    g.fillStyle = '#e8e9ec';
    g.fillText(cost, cx - wAll / 2, canvas.height * 0.72);
    g.fillStyle = '#5fd38a';
    g.fillText(profit, cx - wAll / 2 + wCost, canvas.height * 0.72);
  } else {
    g.fillStyle = '#9aa0ac';
    fit('No prices yet', 64, 600);
    g.fillText('No prices yet', cx, canvas.height * 0.72);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
