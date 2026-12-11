/* Persistence layer: everything lives in localStorage, keyed under one root object. */

const STORAGE_KEY = 'palletmaker_state_v1';

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    return { ...defaultState(), ...parsed };
  } catch (e) {
    console.error('Failed to load PalletMaker state, starting fresh.', e);
    return defaultState();
  }
}

let quotaWarningShown = false; // avoid re-alerting on every periodic autosave tick once already told
let lastSavedJson = null; // the exact string last written, so an unchanged state isn't rewritten

function saveState(state) {
  const json = JSON.stringify(state);
  // The 4-second safety-net autosave (main.js) and the many explicit saveState() calls made this
  // rewrite the full state -- to localStorage AND to the connected file on disk -- even when
  // nothing had changed since the last write. Stringifying is unavoidable to know that, but the
  // storage write and the disk write (the expensive, I/O-bound parts) are skipped when the result
  // is byte-identical to what was last saved.
  if (json === lastSavedJson) return;
  try {
    localStorage.setItem(STORAGE_KEY, json);
    lastSavedJson = json;
  } catch (e) {
    // Real, previously-silent failure mode: localStorage typically caps around 5-10MB per origin,
    // and full-resolution uploaded photos can burn through that fast (several MB apiece). Before
    // this, a quota failure here threw uncaught and nothing after it ran -- the app would look like
    // it saved (no error visible anywhere) while actually not persisting a single byte, so a later
    // reload/crash lost everything back to whenever a save last genuinely fit. Now it's surfaced
    // clearly instead, once per session so it doesn't re-alert on every 4s autosave tick.
    console.error('Failed to save PalletMaker state to localStorage.', e);
    if (!quotaWarningShown) {
      quotaWarningShown = true;
      alert('PalletMaker could not save your work to this browser -- it likely ran out of local storage space. Connect "Save to Computer" (top of the page) so your work saves to a real file instead, or remove some photos to free up room.');
    }
  }
  // Mirror out to a real file on disk too, if the user has connected one (fileSync.js) -- a
  // silent no-op when unsupported/not connected, so this is safe to call from every existing
  // saveState() call site with no other changes needed. Runs even if the localStorage save above
  // failed -- a connected file is actually MORE likely to succeed in exactly that situation, since
  // it isn't bound by the same small per-origin quota.
  if (typeof FileSync !== 'undefined') FileSync.write(json);
}

function defaultState() {
  return {
    itemTypes: [],
    cases: [],
    projects: [],
    activeProjectId: null
  };
}

/* Bota switch (Andrew 2026-12-10, per project, the phone's Bota switch on the desktop): with
   project.bota on, every stack topped by a case and with no units placed on it by hand gets 3 units
   of that case's product on top, side by side at real unit size, centred on the case and flush
   with its front (local +y, the side the front photo faces). They are not stored: the Grid, 3D
   Viewer, AR file, Spec Sheet, tally and the phone's desktop import all draw and count them from
   here (mobile/desktop.js has the same math). Each set of 3 counts as one whole case of that product
   (caseShare 1/3 per unit), whatever the product's units per case. Units placed by hand on a stack
   replace its set. Hand-placed units stopped stacking on case tops 3/4 into a big display on
   Andrew's work computer, cause unknown until that project is seen. */
const BOTA_UNITS = 3;

function autoBotaToppers(project, stack) {
  if (!project || !project.bota || !stack || (stack.toppers && stack.toppers.length) || !stack.items || !stack.items.length) return [];
  const top = stack.items[stack.items.length - 1];
  if (top.kind !== 'case') return [];
  const c = Cases.getCase(top.caseId);
  const it = c ? ItemTypes.getItemType(c.itemTypeId) : null;
  if (!it || !(it.width > 0) || !(it.depth > 0) || !(it.height > 0)) return [];
  const x0 = (stack.footprintW - BOTA_UNITS * it.width) / 2;
  return Array.from({ length: BOTA_UNITS }, (_, j) => ({
    id: `auto_${stack.id}_${j}`, auto: true,
    dx: x0 + j * it.width, dy: stack.footprintD - it.depth,
    footprintW: it.width, footprintD: it.depth,
    items: [{ kind: 'unit', itemTypeId: c.itemTypeId, swatchId: c.swatchId, caseId: null, caseShare: 1 / BOTA_UNITS }]
  }));
}

// What sits on a stack: the units placed by hand, else the Bota set (none when the switch is off).
function stackToppers(project, stack) {
  return (stack.toppers && stack.toppers.length) ? stack.toppers : autoBotaToppers(project, stack);
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// Reads a File as a data URL, resolving null for a missing/empty file input (an optional image
// field left blank) instead of rejecting.
function readFileAsDataUrl(file) {
  if (!file) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// Re-encodes an uploaded photo down to a display-appropriate size before it ever gets stored --
// the real fix behind Andrew's reported lockup/reload with lost work. Full-resolution phone photos
// (often several MB apiece as base64) were being stored completely as-is on every item type, case
// swatch, and side/back image, with no cap -- every saveState() call does a synchronous
// JSON.stringify + localStorage.setItem of the ENTIRE app state, so a catalog with a couple dozen
// full-size photos could make every single edit take long enough to look like the tab froze, and
// could exceed localStorage's ~5-10MB per-origin quota outright (see saveState()'s new catch
// block above -- that failure was previously silent, compounding the data loss). Capping at 1000px
// on the longest side and re-encoding as JPEG cuts a typical multi-MB photo to tens of KB, with no
// visible quality loss at the sizes this app actually displays images (grid/3D box faces, print
// pages, small thumbnails). Transparent PNGs get a white backing fill first since JPEG has no alpha
// channel -- an acceptable trade-off for product photography, which is rarely transparent to begin
// with. Runs once at upload time, not on every render, so it's a one-time cost per photo.
//
// keepAlpha (image panels only): if the picture really has transparent pixels, skip the white
// backing and store a PNG instead so the panel keeps its see-through areas. Opaque pictures still
// take the small JPEG path.
//
// Case photos (keepAlpha false): a see-through border round the box is cut off first (Andrew
// 2026-12-10). Every 3D view stretches the whole photo across the case face, so a transparent PNG
// with clear space round the box drew the box smaller than the case, with a white frame (the
// clear part became white below). Only the outer border goes: clear areas inside the picture stay.
function downscaleImageDataUrl(dataUrl, maxDim = 1000, quality = 0.85, keepAlpha = false) {
  return new Promise((resolve) => {
    if (!dataUrl) { resolve(null); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const crop = keepAlpha
          ? { x: 0, y: 0, w: img.width, h: img.height }
          : findImageContentBounds(img, (r, g, b, a) => a > CLEAR_ALPHA);
        const scale = Math.min(1, maxDim / Math.max(crop.w, crop.h));
        const w = Math.max(1, Math.round(crop.w * scale));
        const h = Math.max(1, Math.round(crop.h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (keepAlpha) {
          ctx.drawImage(img, 0, 0, w, h);
          const px = ctx.getImageData(0, 0, w, h).data;
          let hasAlpha = false;
          for (let i = 3; i < px.length; i += 4) {
            if (px[i] < 255) { hasAlpha = true; break; }
          }
          if (hasAlpha) { resolve(canvas.toDataURL('image/png')); return; }
          ctx.clearRect(0, 0, w, h);
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, crop.x, crop.y, crop.w, crop.h, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      } catch (e) {
        resolve(dataUrl); // fall back to the original rather than losing the image entirely
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

const CLEAR_ALPHA = 16;  // alpha at or below this counts as see-through when trimming a border
const WHITE_MIN = 238;   // r, g and b all at or above this counts as blank white (JPEG noise included)

// The smallest rectangle holding every pixel keep(r, g, b, a) says is content, scanning in from
// each edge. A row or column counts as border if at most 0.5% of its pixels are content, so a few
// stray JPEG specks don't stop the trim. Returns the whole image when nothing would be cut, or
// when the content would be under 5% of the picture (an almost blank photo is left alone).
function findImageContentBounds(img, keep) {
  const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
  const whole = { x: 0, y: 0, w: W, h: H };
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, W, H).data;
  const isContent = (x, y) => { const i = (y * W + x) * 4; return keep(px[i], px[i + 1], px[i + 2], px[i + 3]); };
  const rowBlank = (y, x0, x1) => {
    const allow = Math.floor((x1 - x0) * 0.005);
    let n = 0;
    for (let x = x0; x < x1; x++) if (isContent(x, y) && ++n > allow) return false;
    return true;
  };
  const colBlank = (x, y0, y1) => {
    const allow = Math.floor((y1 - y0) * 0.005);
    let n = 0;
    for (let y = y0; y < y1; y++) if (isContent(x, y) && ++n > allow) return false;
    return true;
  };
  let top = 0, bottom = H, left = 0, right = W;
  while (top < bottom && rowBlank(top, 0, W)) top++;
  while (bottom > top && rowBlank(bottom - 1, 0, W)) bottom--;
  while (left < right && colBlank(left, top, bottom)) left++;
  while (right > left && colBlank(right - 1, top, bottom)) right--;
  const w = right - left, h = bottom - top;
  if (w <= 0 || h <= 0 || w * h < W * H * 0.05) return whole;
  return { x: left, y: top, w, h };
}

// For photos already saved before the upload trim existed: the clear border was filled white and
// stored as a JPEG, so it is gone as transparency. Cuts a plain white border off instead. Resolves
// { value, trimmed }: the original string, untouched, when there was no white border to cut.
function trimWhiteBorderDataUrl(dataUrl, quality = 0.85) {
  return new Promise((resolve) => {
    if (!dataUrl) { resolve({ value: dataUrl, trimmed: false }); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const crop = findImageContentBounds(img, (r, g, b, a) => a > CLEAR_ALPHA && !(r >= WHITE_MIN && g >= WHITE_MIN && b >= WHITE_MIN));
        // A sliver (NG SB in his 10-24 catalog has a 1 px white column) isn't visible on a case,
        // and re-saving the JPEG for it would only cost quality. Trim only when some side loses
        // at least 3 px and 1% of that side's length.
        const cuts = [[crop.x, img.width], [img.width - crop.x - crop.w, img.width], [crop.y, img.height], [img.height - crop.y - crop.h, img.height]];
        if (!cuts.some(([cut, len]) => cut >= Math.max(3, len * 0.01))) { resolve({ value: dataUrl, trimmed: false }); return; }
        const canvas = document.createElement('canvas');
        canvas.width = crop.w;
        canvas.height = crop.h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, crop.w, crop.h);
        ctx.drawImage(img, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
        resolve({ value: canvas.toDataURL('image/jpeg', quality), trimmed: true });
      } catch (e) {
        resolve({ value: dataUrl, trimmed: false });
      }
    };
    img.onerror = () => resolve({ value: dataUrl, trimmed: false });
    img.src = dataUrl;
  });
}

// Samples a photo's average color (16x16 offscreen canvas downsample) so it can be cached on a
// swatch as a cheap flat-color stand-in for its actual image -- viewer3d.js already did this same
// sampling per-mesh-build for its own fallback-face color; this is the same math, just taking a
// data URL directly (no live <img> element required) so it can run once at swatch-creation time
// and be persisted, instead of every render.
function computeAverageColorFromDataUrl(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl) { resolve(null); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const size = 16;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        let r = 0, g = 0, b = 0, count = 0;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; count++;
        }
        resolve(`rgb(${Math.round(r / count)}, ${Math.round(g / count)}, ${Math.round(b / count)})`);
      } catch (e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

// Flat-color stand-in for a swatch's actual photo, for any small preview/thumbnail that doesn't
// need the real image -- item type/case list rows, palette chips, the swatch editor's mini cards.
// Andrew reported the whole tab crashing (not just freezing) on Edge, consistent with the browser
// running out of memory: even after the grid itself stopped rendering full photos (an earlier fix),
// every one of THESE small thumbnails was still a CSS background-image of the real, potentially
// full-resolution photo -- with dozens of item types/cases each carrying one, that's a lot of
// decoded bitmap data resident in memory simultaneously just to show tiny preview squares. Reusing
// the cached avgColor (same predominant-color sampling used for the grid) here too removes every
// remaining place in the app that decodes a full photo just to render a thumbnail. Falls back to
// the swatch's flat hand-picked color for old data that hasn't been through Recompress Photos yet
// -- still zero decode cost, just not yet the true predominant color for that one swatch.
function getSwatchFlatColor(sw) {
  if (!sw) return '#888888';
  return sw.avgColor || sw.color || '#888888';
}

// Grip for dragging a list row to a new place (Item Types and Cases lists, Andrew 2026-12-10).
// Pointer events on the grip only, not HTML drag and drop, so it never mixes with photos dropped
// on the Item Types list or with the Grid's draggable chips, and the rest of the row still opens
// it on click. A line on the row edge shows where it will land. onMove(from, to) gets the row's
// index before and its index after the move, both counted in the list as it is drawn.
function makeReorderGrip(listEl, row, from, onMove) {
  const grip = document.createElement('span');
  grip.className = 'row-grip';
  grip.textContent = '⠿';
  grip.title = 'Drag to move';
  grip.addEventListener('click', (e) => e.stopPropagation());

  let others = [];
  let to = from;
  let scrollTimer = null;
  let lastY = 0;

  function clearMarks() {
    others.forEach(r => r.classList.remove('drop-before', 'drop-after'));
  }
  function place(y) {
    lastY = y;
    to = others.filter(r => { const b = r.getBoundingClientRect(); return b.top + b.height / 2 < y; }).length;
    clearMarks();
    if (others.length === 0) return;
    if (to < others.length) others[to].classList.add('drop-before');
    else others[others.length - 1].classList.add('drop-after');
  }
  // keeps the page scrolling while the pointer is held near the top or bottom of the window
  function autoScroll() {
    const edge = 50;
    const step = lastY < edge ? -14 : lastY > window.innerHeight - edge ? 14 : 0;
    if (step) { window.scrollBy(0, step); place(lastY); }
  }
  function finish(commit) {
    clearInterval(scrollTimer);
    clearMarks();
    row.classList.remove('dragging');
    listEl.classList.remove('reordering');
    grip.removeEventListener('pointermove', onPointerMove);
    grip.removeEventListener('pointerup', onPointerUp);
    grip.removeEventListener('pointercancel', onPointerCancel);
    if (commit && to !== from) onMove(from, to);
  }
  function onPointerMove(e) { place(e.clientY); }
  function onPointerUp() { finish(true); }
  function onPointerCancel() { finish(false); }

  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    grip.setPointerCapture(e.pointerId);
    others = Array.from(listEl.querySelectorAll(':scope > .item-type-row')).filter(r => r !== row);
    to = from;
    lastY = e.clientY;
    row.classList.add('dragging');
    listEl.classList.add('reordering');
    grip.addEventListener('pointermove', onPointerMove);
    scrollTimer = setInterval(autoScroll, 30);
    grip.addEventListener('pointerup', onPointerUp);
    grip.addEventListener('pointercancel', onPointerCancel);
  });
  return grip;
}

// Moves one entry of an array from index `from` to index `to` (to counted after it is taken out).
function moveArrayItem(arr, from, to) {
  const [item] = arr.splice(from, 1);
  arr.splice(to, 0, item);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Renders Grid.computeTally()'s rows as an HTML table string -- shared by the grid print and the
// 3D viewer print, so both list "every item in the display, how many of each" the same way.
function buildTallyTableHtml(rows) {
  if (!rows || rows.length === 0) {
    return '<p class="print-tally-empty">Nothing placed yet.</p>';
  }

  let totalCost = 0;
  let totalRevenue = 0;
  let totalCases = 0;
  let totalLooseUnits = 0;
  const bodyRows = rows.map(r => {
    totalCost += r.cost;
    totalRevenue += r.revenue;
    totalCases += r.cases;
    totalLooseUnits += r.looseUnits;
    return `<tr>
      <td>${escapeHtml(r.label)}</td>
      <td>${r.cases}</td>
      <td>${r.looseUnits > 0 ? r.looseUnits : '—'}</td>
      <td>$${r.cost.toFixed(2)}</td>
      <td>$${r.revenue.toFixed(2)}</td>
    </tr>`;
  }).join('');

  return `<table class="tally-table">
    <thead><tr><th>Item</th><th>Cases</th><th>Loose units</th><th>Cost</th><th>Revenue</th></tr></thead>
    <tbody>${bodyRows}</tbody>
    <tfoot><tr><td>Total</td><td>${totalCases}</td><td>${totalLooseUnits > 0 ? totalLooseUnits : '—'}</td><td>$${totalCost.toFixed(2)}</td><td>$${totalRevenue.toFixed(2)}</td></tr></tfoot>
  </table>`;
}
