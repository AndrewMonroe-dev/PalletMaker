/* Desktop displays on the phone, view only (Andrew 2026-12-10, his option A).

   The desktop Backup All file carries every desktop project. Each time the phone loads the catalog
   from it, the projects with at least one case or unit placed become "from desktop" displays: shown
   on the Displays screen, opened in AR and on the Order screen exactly as designed, never edited on
   the phone. Every load replaces the whole desktop set, so the phone mirrors the desktop (a display
   deleted there is gone here after the next load). A price typed on the phone's Order screen is
   kept across loads, matched by the desktop project id.

   Desktop placement is free-form (stacks anywhere, at any angle, in rotated groups, reversed, with
   toppers and loose units, plus upright image panels), so it cannot become phone rows. Instead the
   placement is worked out once, at load time, with the desktop's own math (js/viewer3d.js
   addStacksToScene, addStackMeshes, addItemColumn, getItemFootprint, getItemHeight, stackFacingAngle,
   and js/grid.js getGroupMembers, resolveSwatch, computeTally), and stored as plain boxes.

   Stored format:
     { id: 'desk_' + project id, source: 'desktop', name, updatedAt, price,
       boxes:  [ { w, h, d, x, y, z, a, front, side, back, color } ],   inches, a = turn about y in radians
       panels: [ { dataUrl, w, h, x, y, z, a, flipH, flipV } ],          x, y, z = panel centre
       skus:   [ { id, name, front, color, cost, upc, cases } ],        Order lines
       width, depth, height, caseCount, unitCount, stackCount, missing }
   Axes as layout.js: x right, y up, z toward the viewer (front). The model is centred left to right
   and front to back on the product itself, not on the desktop floor area, with y = 0 on the floor.
   Pallet markers and the floor rectangle are left out (the desktop's own AR leaves pallets out too,
   and phone displays stand on the real floor). */

export const DESK_PREFIX = 'desk_';

export function isDesktop(d) {
  return !!d && d.source === 'desktop';
}

// Desktop item types and cases by id, plus swatch lookup, as the desktop's resolveSwatch.
function index(backup) {
  const itemTypes = new Map((backup.itemTypes || []).map(it => [it.id, it]));
  const cases = new Map((backup.cases || []).map(c => [c.id, c]));
  const swatch = (itemTypeId, swatchId) => {
    const it = itemTypes.get(itemTypeId);
    if (!it || !Array.isArray(it.palette)) return null;
    return it.palette.find(s => s.id === swatchId) || null;
  };
  return { itemTypes, cases, swatch };
}

// One placed item's size, as viewer3d.js getItemFootprint and getItemHeight. Null when its case or
// item type was deleted on the desktop.
function itemSize(item, ix) {
  if (item.kind === 'case') {
    const c = ix.cases.get(item.caseId);
    const it = c ? ix.itemTypes.get(c.itemTypeId) : null;
    if (!c || !it) return null;
    return { w: c.cols * it.width, d: c.layers * it.depth, h: c.rows * it.height };
  }
  const it = ix.itemTypes.get(item.itemTypeId);
  return it ? { w: it.width, d: it.depth, h: it.height } : null;
}

/* The desktop's Bota switch (project.bota, js/storage.js autoBotaToppers, Andrew 2026-12-10): a
   stack topped by a case, with no units placed on it by hand, gets 3 units of that product on top,
   side by side, centred, flush with the front. Each unit is a third of a whole case (caseShare). */
const BOTA_UNITS = 3;
function autoBota(project, s, ix) {
  if (!project.bota || (s.toppers && s.toppers.length) || !s.items || !s.items.length) return [];
  const top = s.items[s.items.length - 1];
  if (top.kind !== 'case') return [];
  const c = ix.cases.get(top.caseId);
  const it = c ? ix.itemTypes.get(c.itemTypeId) : null;
  if (!it || !(it.width > 0) || !(it.depth > 0) || !(it.height > 0)) return [];
  const x0 = (s.footprintW - BOTA_UNITS * it.width) / 2;
  return Array.from({ length: BOTA_UNITS }, (_, j) => ({
    dx: x0 + j * it.width, dy: s.footprintD - it.depth, footprintW: it.width, footprintD: it.depth,
    items: [{ kind: 'unit', itemTypeId: c.itemTypeId, swatchId: c.swatchId, caseShare: 1 / BOTA_UNITS }]
  }));
}

/* Turns one desktop project into a phone display record, or null when nothing is placed in it.
   `images` is the phone catalog's image store: swatch photos used here are added to it under the
   same keys buildCatalog uses (swatch id + face), so a photo shared with a case is stored once. */
export function convertProject(project, ix, images, importedAt) {
  const W = Number(project.footprintWidth) || 0;
  const D = Number(project.footprintDepth) || 0;
  const sceneX = (gx) => gx - W / 2;   // viewer3d.js toSceneX
  const sceneZ = (gy) => gy - D / 2;   // viewer3d.js toSceneZ

  const imgKey = (sw, face, url) => {
    if (!url || !sw) return null;
    const key = sw.id + '.' + face;
    if (!images[key]) images[key] = url;
    return key;
  };

  const boxes = [];
  const skus = new Map();
  let caseCount = 0, unitCount = 0, missing = 0, stackCount = 0;

  // A column of items (a stack's base or a topper) from startHeight up, as viewer3d.js addItemColumn.
  function column(items, cx, cy, faceDeg, startHeight, fallbackW, fallbackD) {
    let y = startHeight;
    for (const item of items || []) {
      const size = itemSize(item, ix);
      const h = size ? size.h : 1;
      const w = size ? size.w : fallbackW;
      const d = size ? size.d : fallbackD;
      const sw = ix.swatch(item.itemTypeId, item.swatchId);
      boxes.push({
        w, h, d,
        x: sceneX(cx), y: y + h / 2, z: sceneZ(cy),
        a: -(faceDeg * Math.PI) / 180,
        front: imgKey(sw, 'f', sw && sw.image),
        side: imgKey(sw, 's', sw && sw.sideImage),
        back: imgKey(sw, 'b', sw && sw.backImage),
        color: sw ? ((sw.image && sw.avgColor) || sw.color || '#888888') : '#888888'
      });
      y += h;
      if (item.kind === 'case') caseCount++; else unitCount++;
      count(item);
    }
    return y;
  }

  // Order lines, as grid.js computeTally: every unit an item adds (a case's rows x cols x layers,
  // or 1 per loose unit) summed per item type and colour. The phone orders whole cases, so the sum
  // is rounded UP to cases. Items whose case or item type was deleted are left out (`missing`).
  function count(item) {
    let it, swatchId, units;
    if (item.kind === 'case') {
      const c = ix.cases.get(item.caseId);
      it = c ? ix.itemTypes.get(c.itemTypeId) : null;
      if (!c || !it) { missing++; return; }
      swatchId = c.swatchId;
      units = c.rows * c.cols * c.layers;
    } else {
      it = ix.itemTypes.get(item.itemTypeId);
      if (!it) { missing++; return; }
      swatchId = item.swatchId;
      units = item.caseShare && Number(it.unitsPerCase) > 0 ? Number(it.unitsPerCase) * item.caseShare : 1;
    }
    const id = it.id + '|' + swatchId;
    let s = skus.get(id);
    if (!s) {
      const sw = ix.swatch(it.id, swatchId);
      s = {
        id,
        name: (it.name || 'Item') + (sw && sw.name ? ' - ' + sw.name : ''),
        front: imgKey(sw, 'f', sw && sw.image),
        color: sw ? ((sw.image && sw.avgColor) || sw.color || '#888888') : '#888888',
        cost: Number(it.costPerCase) || 0,
        upc: Number(it.unitsPerCase) > 0 ? Number(it.unitsPerCase) : null,
        units: 0, items: 0
      };
      skus.set(id, s);
    }
    s.units += units;
    s.items++;
  }

  // A stack: its base column, then its toppers on top, as viewer3d.js addStackMeshes.
  function stack(s, cx, cy, positionDeg) {
    stackCount++;
    const faceDeg = positionDeg + (s.facingFlipped ? 180 : 0); // stackFacingAngle
    const base = column(s.items, cx, cy, faceDeg, 0, s.footprintW, s.footprintD);
    const a = (positionDeg * Math.PI) / 180;
    const cos = Math.cos(a), sin = Math.sin(a);
    const toppers = (s.toppers && s.toppers.length) ? s.toppers : autoBota(project, s, ix);
    for (const t of toppers) {
      const ox = t.dx + t.footprintW / 2 - s.footprintW / 2;
      const oy = t.dy + t.footprintD / 2 - s.footprintD / 2;
      column(t.items, cx + ox * cos - oy * sin, cy + ox * sin + oy * cos, faceDeg, base, t.footprintW, t.footprintD);
    }
  }

  const stacks = project.stacks || [];
  for (const s of stacks.filter(s => !s.groupId)) {
    stack(s, s.x + s.footprintW / 2, s.y + s.footprintD / 2, s.angle || 0);
  }
  // grouped stacks sit round the group's centre, all turned by the group's angle (grid.js getGroupMembers)
  for (const g of project.groups || []) {
    const a = (g.angle * Math.PI) / 180;
    const cos = Math.cos(a), sin = Math.sin(a);
    for (const memberId of g.memberIds || []) {
      const m = g.members && g.members[memberId];
      const s = stacks.find(x => x.id === memberId);
      if (!m || !s) continue;
      stack(s, g.centerX + m.dx * cos - m.dy * sin, g.centerY + m.dx * sin + m.dy * cos, g.angle);
    }
  }

  if (!boxes.length) return null;

  // upright image panels, as viewer3d.js buildArImagePanel: centre (x, heightOffGround + h/2, y)
  const panels = (project.imagePanels || []).filter(p => p.dataUrl && p.width > 0 && p.height > 0).map(p => ({
    dataUrl: p.dataUrl,
    w: p.width, h: p.height,
    x: sceneX(p.x), y: (p.heightOffGround || 0) + p.height / 2, z: sceneZ(p.y),
    a: -((p.rotationY || 0) * Math.PI) / 180,
    flipH: !!p.flipH, flipV: !!p.flipV
  }));

  // centre the product (boxes and panels, as turned) on x = 0, z = 0
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, height = 0;
  const reach = (x, z, hw, hd, a) => {
    const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    const ex = hw * c + hd * s, ez = hw * s + hd * c;
    minX = Math.min(minX, x - ex); maxX = Math.max(maxX, x + ex);
    minZ = Math.min(minZ, z - ez); maxZ = Math.max(maxZ, z + ez);
  };
  for (const b of boxes) { reach(b.x, b.z, b.w / 2, b.d / 2, b.a); height = Math.max(height, b.y + b.h / 2); }
  for (const p of panels) { reach(p.x, p.z, p.w / 2, 0, p.a); height = Math.max(height, p.y + p.h / 2); }
  const midX = (minX + maxX) / 2, midZ = (minZ + maxZ) / 2;
  for (const o of [...boxes, ...panels]) { o.x -= midX; o.z -= midZ; }

  const lines = [...skus.values()].map(s => ({
    id: s.id, name: s.name, front: s.front, color: s.color, cost: s.cost, upc: s.upc,
    cases: s.upc ? Math.ceil(s.units / s.upc) : s.items
  }));

  return {
    id: DESK_PREFIX + project.id,
    source: 'desktop',
    name: (project.name || 'Desktop display').trim(),
    updatedAt: importedAt,
    price: null,
    boxes, panels, skus: lines,
    width: maxX - minX, depth: maxZ - minZ, height,
    caseCount, unitCount, stackCount, missing
  };
}

/* Every desktop project in a Backup All file that has something placed, as phone display records.
   `old` is the phone's current display list: a price typed for a desktop display is carried over. */
export function importDesktopDisplays(backup, images, old) {
  const ix = index(backup);
  const importedAt = new Date().toISOString();
  const oldPrice = new Map((old || []).filter(isDesktop).map(d => [d.id, d.price || null]));
  const out = [];
  for (const p of backup.projects || []) {
    const d = convertProject(p, ix, images, importedAt);
    if (!d) continue;
    d.price = oldPrice.get(d.id) || null;
    out.push(d);
  }
  return out;
}

// Order lines for a desktop display, in the same shape as layout.js orderLines.
export function desktopOrderLines(d) {
  return d.skus.map(c => ({ c, cases: c.cases }));
}

export function desktopWarnings(d) {
  if (!d.missing) return [];
  return [`${d.missing} item${d.missing === 1 ? ' uses a case or item type' : 's use cases or item types'} deleted on the desktop. Shown as grey boxes and left out of Order.`];
}
