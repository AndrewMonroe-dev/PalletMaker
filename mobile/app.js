/* PalletMaker phone version. Builds simple displays (rows of stacked case columns) from the
   desktop catalog and opens them in iPhone AR. Desktop PalletMaker is untouched by this folder.

   Storage is IndexedDB, not localStorage: the catalog carries every case photo and would blow
   through localStorage's ~5 MB cap (the same cap that bit the desktop app). Two keys:
     catalog  -> { loadedAt, fileName, cases: [...], images: { key: dataUrl }, skipped }
     displays -> [ display, ... ]  (format documented in layout.js, and in desktop.js for the
                 view-only displays "from desktop", which sit in the same list) */

import { layoutDisplay, displayWarnings, countText, fmtIn, BOTA_UNITS, orderLines, orderTotals, unitsPerCase, catalogUnitCost, DEFAULT_UNIT_RETAIL, facesBack, isTwoSided } from './layout.js';
import { isDesktop, importDesktopDisplays, desktopOrderLines, desktopWarnings } from './desktop.js';

// ---------- storage ----------

const DB_NAME = 'palletmaker-mobile';
let dbPromise = null;

/* One open connection, reused. Safari can close it on its own (seen in WebKit testing
   2026-11-27: "The database connection is closing", and every save after it failed). So the
   connection forgets itself when it closes, and each read or write that fails is tried once
   more on a fresh connection before the error reaches the screen. */
function db() {
  if (!dbPromise) {
    const p = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => {
        const d = req.result;
        const forget = () => { if (dbPromise === p) dbPromise = null; };
        d.onclose = forget;
        d.onversionchange = () => { d.close(); forget(); };
        resolve(d);
      };
      req.onerror = () => { if (dbPromise === p) dbPromise = null; reject(req.error); };
    });
    dbPromise = p;
  }
  return dbPromise;
}

function dropDb() {
  const p = dbPromise;
  dbPromise = null;
  if (p) p.then(d => { try { d.close(); } catch (e) { /* already closed */ } }, () => {});
}

// Runs one request on the kv store and resolves with its result once the transaction completes.
function runTx(d, mode, makeRequest) {
  return new Promise((resolve, reject) => {
    const tx = d.transaction('kv', mode); // throws if the connection is closing, which rejects
    const req = makeRequest(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error || req.error);
    tx.onabort = () => reject(tx.error || new Error('Save was cancelled by the browser.'));
  });
}

async function withStore(mode, makeRequest) {
  try {
    return await runTx(await db(), mode, makeRequest);
  } catch (e) {
    dropDb(); // second and last try, on a new connection
    return runTx(await db(), mode, makeRequest);
  }
}

function kvGet(key) {
  return withStore('readonly', store => store.get(key));
}

function kvSet(key, value) {
  return withStore('readwrite', store => store.put(value, key)).then(() => {});
}

// ---------- state ----------

let catalog = null;
let casesById = new Map();
let displays = [];
let displaysRead = false;    // true once the saved list has been read (see ensureDisplays)
const deletedIds = new Set(); // deleted this session, so a late read can't bring them back
let current = null;      // the display open on the build screen
let colEdit = null;      // { r, i } column open in the sheet
let pickerMode = null;   // { type: 'add', r } or { type: 'swap', r, i }
let lastCount = 4;       // height a new column starts at
let arUrl = null;
let arFile = null;
let recapFile = null;    // order recap picture, sent along with the AR file (recap.js)

const $ = (id) => document.getElementById(id);

// ---------- catalog import (desktop Backup All file) ----------

// Same size math as the desktop viewer3d.js getItemFootprint / getItemHeight:
// a case is cols x width wide, layers x depth deep, rows x height tall.
function buildCatalog(backup, fileName) {
  const itById = new Map(backup.itemTypes.map(it => [it.id, it]));
  const cases = [];
  const images = {};
  let skipped = 0;

  for (const c of backup.cases) {
    const it = itById.get(c.itemTypeId);
    const palette = (it && Array.isArray(it.palette)) ? it.palette : [];
    const sw = palette.find(s => s.id === c.swatchId) || palette[0] || null;
    const w = Number(c.cols) * Number(it && it.width);
    const d = Number(c.layers) * Number(it && it.depth);
    const h = Number(c.rows) * Number(it && it.height);
    if (!it || !(w > 0) || !(d > 0) || !(h > 0)) { skipped++; continue; }

    const imgKey = (face, url) => {
      if (!url || !sw) return null;
      const key = sw.id + '.' + face; // swatches are shared between cases, keep one copy each
      images[key] = url;
      return key;
    };

    cases.push({
      id: c.id,
      name: (c.name || it.name || 'Case').trim(),
      sub: `${it.name || ''}${it.name ? ', ' : ''}${c.rows}x${c.cols}x${c.layers}`,
      w, d, h,
      // one unit's own size, used for the open units on top when the Bota switch is on
      uw: Number(it.width), ud: Number(it.depth), uh: Number(it.height),
      // desktop item type money fields, for the Order screen: $ per real case, units in a case
      // (the desktop's margin is not used, the phone's store price defaults to $19.99)
      cost: Number(it.costPerCase) || 0,
      upc: Number(it.unitsPerCase) > 0 ? Number(it.unitsPerCase) : null,
      front: imgKey('f', sw && sw.image),
      side: imgKey('s', sw && sw.sideImage),
      back: imgKey('b', sw && sw.backImage),
      color: (sw && ((sw.image && sw.avgColor) || sw.color)) || '#888888'
    });
  }

  // Kept in the desktop Cases tab order, which Andrew sets by dragging (2026-12-10). Was A to Z.
  return { loadedAt: new Date().toISOString(), fileName, cases, images, skipped };
}

function setCatalog(cat) {
  catalog = cat;
  casesById = new Map(cat ? cat.cases.map(c => [c.id, c]) : []);
}

// Same name and same item type and pack: how a remade case is recognised (keepPhoneDisplayCases).
function caseKey(c) {
  return (c.name + '|' + c.sub).toLowerCase();
}

/* Phone displays remember each column by the desktop's case id. A new Backup All can carry new ids
   for the same cases (deleted and made again, or a backup from another browser or computer), and
   that blanked every phone display Andrew had on 2026-12-10. So on every catalog load, and on
   Restore displays: a column whose case id is not in `cat` is matched to the case with the same
   name, item type and pack. A case that matches nothing is kept in `cat`, with its photos, for those
   displays only (kept: true, left out of the case list). `from` is where the columns' cases came
   from: the catalog being replaced, or a saved displays file. Changes `list` and `cat` in place. */
function keepPhoneDisplayCases(list, cat, from) {
  const byId = new Map(cat.cases.map(c => [c.id, c]));
  const byName = new Map();
  for (const c of cat.cases) if (!c.kept && !byName.has(caseKey(c))) byName.set(caseKey(c), c);
  const fromById = new Map((from.cases || []).map(c => [c.id, c]));
  let relinked = 0, kept = 0;
  for (const d of list) {
    if (isDesktop(d) || !Array.isArray(d.rows)) continue;
    for (const row of d.rows) for (const col of row) {
      if (byId.has(col.caseId)) continue;
      const old = fromById.get(col.caseId);
      if (!old) continue; // already missing before this load, nothing to go on
      const match = byName.get(caseKey(old));
      if (match) { col.caseId = match.id; relinked++; continue; }
      const k = { ...old, kept: true };
      for (const [face, letter] of [['front', 'f'], ['side', 's'], ['back', 'b']]) {
        const url = old[face] && from.images && from.images[old[face]];
        k[face] = url ? 'kept.' + old.id + '.' + letter : null;
        if (url) cat.images[k[face]] = url;
      }
      cat.cases.push(k);
      byId.set(k.id, k);
      kept++;
    }
  }
  return { relinked, kept };
}

function keptText(r) {
  return (r.relinked ? `, ${r.relinked} column${r.relinked === 1 ? '' : 's'} reconnected by name` : '') +
    (r.kept ? `, ${r.kept} case${r.kept === 1 ? '' : 's'} kept for your phone displays` : '');
}

async function handleCatalogFile(file) {
  busy('Reading catalog...');
  try {
    await ensureDisplays();
    const text = await file.text();
    let backup;
    try { backup = JSON.parse(text); } catch (e) {
      throw new Error('That file is not a PalletMaker backup (it could not be read as JSON).');
    }
    if (!backup || !Array.isArray(backup.itemTypes) || !Array.isArray(backup.cases)) {
      throw new Error('That file is not a PalletMaker Backup All file.');
    }
    const cat = buildCatalog(backup, file.name);
    if (!cat.cases.length) {
      throw new Error('That backup has no usable cases. Set up cases on the desktop first, then send a new Backup All file.');
    }
    // the desktop's displays come along, replacing the last set (desktop.js). Their photos join the
    // catalog's, so both are saved together.
    const desk = importDesktopDisplays(backup, cat.images, displays);
    const keep = keepPhoneDisplayCases(displays, cat, catalog || { cases: [], images: {} });
    await kvSet('catalog', cat);
    setCatalog(cat);
    displays = displays.filter(d => !isDesktop(d)).concat(desk);
    await kvSet('displays', displays);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    renderHome();
    toast(`Catalog loaded: ${cat.cases.length} case${cat.cases.length === 1 ? '' : 's'}` +
      (cat.skipped ? `, ${cat.skipped} skipped (missing item type or size)` : '') +
      `, ${desk.length} desktop display${desk.length === 1 ? '' : 's'}` + keptText(keep) + '.', keep.relinked || keep.kept ? 6000 : 3500);
  } catch (e) {
    toast(e.message || String(e), 6000);
  } finally {
    busy(null);
  }
}

// ---------- displays ----------

const READ_FAIL = 'Your saved displays could not be read. Close PalletMaker fully and reopen it. Nothing was changed.';

/* The saved list is read once when the app opens (start). If that read failed, the list in memory
   is not the whole story, and saving it would write over every display on the phone. So every save
   and every catalog load comes through here first: until the saved list has been read, it is read
   again and merged in. If it still can't be read, nothing is saved (READ_FAIL). Returns how many
   saved displays were brought back into the list. */
async function ensureDisplays() {
  if (displaysRead) return 0;
  let saved;
  try { saved = (await kvGet('displays')) || []; } catch (e) { throw new Error(READ_FAIL); }
  if (displaysRead) return 0;
  const have = new Set(displays.map(d => d.id));
  const back = saved.filter(d => d && !have.has(d.id) && !deletedIds.has(d.id));
  displays.push(...back);
  displaysRead = true;
  return back.length;
}

function saveDisplays() {
  ensureDisplays()
    .then(back => {
      if (back && !$('viewHome').hidden) renderHome();
      return kvSet('displays', displays);
    })
    .catch(e => toast(e && e.message === READ_FAIL ? READ_FAIL : 'Could not save: ' + (e && e.message ? e.message : e), 6000));
}

function touch() {
  current.updatedAt = new Date().toISOString();
  saveDisplays();
}

function uid() {
  return 'd_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function newDisplay() {
  let n = displays.length + 1;
  while (displays.some(d => d.name === `Display ${n}`)) n++;
  const d = { id: uid(), name: `Display ${n}`, rows: [[]], updatedAt: new Date().toISOString() };
  displays.unshift(d);
  saveDisplays();
  openBuild(d);
}

function summary(d) {
  if (isDesktop(d)) return `from desktop, ${d.stackCount} stack${d.stackCount === 1 ? '' : 's'}, ${countText(d)}`;
  const lay = layoutDisplay(d, casesById);
  const cols = d.rows.reduce((s, r) => s + r.length, 0);
  return `${isTwoSided(d) ? 'two-sided, ' : ''}${d.bota ? 'Bota, ' : ''}${d.pos ? 'POS sign, ' : ''}${d.rows.length} row${d.rows.length === 1 ? '' : 's'}, ${cols} column${cols === 1 ? '' : 's'}, ${countText(lay)}`;
}

// ---------- rendering helpers ----------

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

function photo(c) {
  const url = c && c.front && catalog.images[c.front];
  const img = el('img', { class: 'ph', alt: '', loading: 'lazy', decoding: 'async' });
  if (url) img.src = url;
  else if (c) img.style.background = c.color;
  return img;
}

let toastTimer = null;
function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function busy(text) {
  $('busy').hidden = !text;
  if (text) $('busyText').textContent = text;
}

// ---------- home ----------

function isStandalone() {
  return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
}

function hintDismissed() {
  try { return localStorage.getItem('pm_mobile_hint') === '1'; } catch (e) { return false; }
}

function renderHome() {
  $('title').textContent = 'PalletMaker';
  $('header-logo').hidden = false;
  $('btnBack').hidden = true;
  $('btnRename').hidden = true;
  $('viewBuild').hidden = true;
  $('viewDesk').hidden = true;
  $('buildBar').hidden = true;
  $('viewHome').hidden = false;

  $('installHint').hidden = isStandalone() || hintDismissed();
  $('noCatalog').hidden = !!catalog;
  $('hasCatalog').hidden = !catalog;
  if (!catalog) return;

  const when = new Date(catalog.loadedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const keptN = catalog.cases.filter(c => c.kept).length;
  $('catalogSummary').textContent = `${catalog.cases.length - keptN} cases, loaded ${when}` +
    (keptN ? `, ${keptN} more kept for your phone displays` : '');

  const list = $('displayList');
  list.replaceChildren();
  const mine = displays.filter(d => !isDesktop(d));
  $('noDisplays').hidden = mine.length > 0;
  // A card per display: 3D picture, name, summary, then Copy and Delete (Andrew 2026-11-28).
  // Tapping the picture or name opens the display for editing, as before.
  for (const d of mine) {
    const canvas = el('canvas', { class: 'thumb', 'aria-hidden': 'true' });
    list.append(el('li', {},
      el('button', { class: 'open', onclick: () => openBuild(d) },
        canvas, el('b', { text: d.name }), el('span', { text: summary(d) })),
      el('div', { class: 'card-actions' },
        el('button', { class: 'mini', text: 'Copy', onclick: () => copyDisplay(d) }),
        el('button', { class: 'mini danger', text: 'Delete', onclick: () => deleteDisplay(d) }))
    ));
    drawThumb(canvas, d);
  }

  // Displays from the desktop (Andrew 2026-12-10): view only, no Copy or Delete, they come and go
  // with the desktop on each catalog load.
  const desk = displays.filter(isDesktop);
  const deskList = $('deskList');
  deskList.replaceChildren();
  $('deskHead').hidden = !desk.length;
  for (const d of desk) {
    const canvas = el('canvas', { class: 'thumb', 'aria-hidden': 'true' });
    deskList.append(el('li', {},
      el('button', { class: 'open', onclick: () => openDesk(d) },
        canvas, el('b', { text: d.name }), el('span', { text: summary(d) }))));
    drawThumb(canvas, d);
  }
}

// ---------- display pictures ----------

// 3D picture per card, drawn by thumb.js. Loaded on first use, like the AR code, so the app opens
// just as fast. A canvas is drawn grey first, so the card keeps its size while the picture renders.
let thumbModule = null;
function drawThumb(canvas, d) {
  const g = canvas.getContext('2d');
  g.fillStyle = '#23262e';
  g.fillRect(0, 0, canvas.width, canvas.height);
  if (!thumbModule) thumbModule = import('./thumb.js');
  thumbModule.then(m => m.drawThumb(canvas, d, catalog), () => { thumbModule = null; });
}

function copyDisplay(d) {
  const c = JSON.parse(JSON.stringify(d));
  c.id = uid();
  c.name = d.name + ' copy';
  c.updatedAt = new Date().toISOString();
  displays.splice(displays.indexOf(d) + 1, 0, c);
  saveDisplays();
  renderHome();
}

function deleteDisplay(d) {
  if (!confirm(`Delete "${d.name}"? This cannot be undone.`)) return;
  deletedIds.add(d.id);
  displays = displays.filter(x => x !== d);
  saveDisplays();
  renderHome();
}

// ---------- build ----------

function openBuild(d) {
  current = d;
  $('header-logo').hidden = true; // room for long display names next to Back and Rename
  $('viewHome').hidden = true;
  $('viewDesk').hidden = true;
  $('viewBuild').hidden = false;
  $('buildBar').hidden = false;
  $('botaToggle').hidden = false;
  $('btnBack').hidden = false;
  $('btnRename').hidden = false;
  renderBuild();
  window.scrollTo(0, document.body.scrollHeight); // front row sits at the bottom
}

// A desktop display: its picture, size, AR and Order. Nothing to edit, so no Rename or Bota.
function openDesk(d) {
  current = d;
  $('header-logo').hidden = true;
  $('title').textContent = d.name;
  $('viewHome').hidden = true;
  $('viewBuild').hidden = true;
  $('viewDesk').hidden = false;
  $('buildBar').hidden = false;
  $('botaToggle').hidden = true;
  $('btnBack').hidden = false;
  $('btnRename').hidden = true;
  $('sizeText').textContent = `${fmtIn(d.width)} W × ${fmtIn(d.depth)} D × ${fmtIn(d.height)} H in\n${countText(d)}`;
  $('sizeText').style.whiteSpace = 'pre-line';
  $('btnAr').disabled = false;
  $('btnOrder').disabled = !d.skus.length;
  $('deskWarnings').replaceChildren(...desktopWarnings(d).map(t => el('div', { class: 'warn', text: t })));
  drawThumb($('deskThumb'), d);
  window.scrollTo(0, 0);
}

function renderBuild() {
  $('title').textContent = current.name;
  const rowsEl = $('rows');
  rowsEl.replaceChildren();

  // back row first (top of screen), front row last (bottom), like looking down from behind the viewer
  for (let r = current.rows.length - 1; r >= 0; r--) {
    const row = current.rows[r];
    const cols = el('div', { class: 'cols' });
    row.forEach((col, i) => {
      const c = casesById.get(col.caseId);
      const tile = el('button', { class: 'col-tile' + (c ? '' : ' missing'), onclick: () => openCol(r, i) });
      if (c) tile.append(photo(c), el('div', { class: 'nm', text: c.name }));
      else tile.append(el('div', { class: 'ph', text: 'Not in catalog' }), el('div', { class: 'nm', text: 'Tap to swap' }));
      tile.append(el('span', { class: 'ct', text: '×' + col.count }));
      if (c && current.bota) tile.append(el('span', { class: 'bt', text: `+${BOTA_UNITS} units` }));
      cols.append(tile);
    });
    cols.append(el('button', { class: 'add-tile', text: '+', 'aria-label': 'Add a column', onclick: () => openPicker({ type: 'add', r }) }));

    const flipped = facesBack(current, r);
    const label = el('div', { class: 'label', text: `Row ${r + 1}` });
    if (flipped) label.append(el('small', { class: 'faces-back', text: 'faces back' }));
    else if (r === 0) label.append(el('small', { text: 'front' }));
    // Flip turns the row to face the back, for a display shoppable from two sides (Andrew 2026-11-29)
    const flip = el('button', { class: 'flip' + (flipped ? ' on' : ''), text: 'Flip', 'aria-pressed': String(flipped), onclick: () => flipRow(r) });
    const back = el('button', { text: '▲ Back', onclick: () => moveRow(r, 1) });
    const fwd = el('button', { text: '▼ Front', onclick: () => moveRow(r, -1) });
    back.disabled = r === current.rows.length - 1;
    fwd.disabled = r === 0;
    const del = el('button', { class: 'danger', text: '✕', 'aria-label': 'Remove row', onclick: () => removeRow(r) });

    rowsEl.append(el('div', { class: 'row-card' + (flipped ? ' flipped' : '') }, el('div', { class: 'row-head' }, label, flip, back, fwd, del), cols));
  }

  $('chkBota').checked = !!current.bota;
  const lay = layoutDisplay(current, casesById);
  $('sizeText').textContent = lay.boxes.length
    ? `${fmtIn(lay.width)} W × ${fmtIn(lay.depth)} D × ${fmtIn(lay.height)} H in\n${countText(lay)}`
    : 'Tap + to add cases';
  $('sizeText').style.whiteSpace = 'pre-line';
  $('btnAr').disabled = !lay.boxes.length;
  $('btnOrder').disabled = !lay.boxes.length;
  renderPos(lay);

  const warn = $('warnings');
  warn.replaceChildren(...displayWarnings(lay).map(t => el('div', { class: 'warn', text: t })));
}

// current.back runs alongside current.rows (layout.js). Brought to the same length before any row
// is added, moved or removed, so each flag stays with its row.
function backFlags() {
  current.back = current.rows.map((_, r) => facesBack(current, r));
  return current.back;
}

function flipRow(r) {
  const back = backFlags();
  back[r] = !back[r];
  touch();
  renderBuild();
}

function moveRow(r, dir) {
  const to = r + dir;
  if (to < 0 || to >= current.rows.length) return;
  const back = backFlags();
  [current.rows[r], current.rows[to]] = [current.rows[to], current.rows[r]];
  [back[r], back[to]] = [back[to], back[r]];
  touch();
  renderBuild();
}

function removeRow(r) {
  if (current.rows[r].length && !confirm(`Remove row ${r + 1} and its ${current.rows[r].length} column(s)?`)) return;
  backFlags().splice(r, 1);
  current.rows.splice(r, 1);
  if (!current.rows.length) { current.rows.push([]); current.back = [false]; }
  touch();
  renderBuild();
}

// ---------- column sheet ----------

function openCol(r, i) {
  colEdit = { r, i };
  renderCol();
  $('colSheet').hidden = false;
}

function renderCol() {
  const row = current.rows[colEdit.r];
  const col = row[colEdit.i];
  const c = casesById.get(col.caseId);
  const img = $('colImg');
  const url = c && c.front && catalog.images[c.front];
  img.removeAttribute('src');
  img.style.background = c ? c.color : '#3a1d1d';
  if (url) img.src = url;
  $('colName').textContent = c ? c.name : 'Case not in catalog';
  $('colDims').textContent = c
    ? `${fmtIn(c.w)} W × ${fmtIn(c.d)} D × ${fmtIn(c.h)} H in per case`
    : 'It was removed on the desktop. Swap it or remove it.';
  $('colCount').textContent = col.count;
  $('btnMinus').disabled = col.count <= 1;
  $('btnPlus').disabled = col.count >= 40;
  $('btnMoveLeft').disabled = colEdit.i === 0;
  $('btnMoveRight').disabled = colEdit.i === row.length - 1;
}

function closeCol() {
  $('colSheet').hidden = true;
  colEdit = null;
}

function changeCount(delta) {
  const col = current.rows[colEdit.r][colEdit.i];
  col.count = Math.max(1, Math.min(40, col.count + delta));
  lastCount = col.count;
  touch();
  renderCol();
  renderBuild();
}

function moveCol(dir) {
  const row = current.rows[colEdit.r];
  const to = colEdit.i + dir;
  if (to < 0 || to >= row.length) return;
  [row[colEdit.i], row[to]] = [row[to], row[colEdit.i]];
  colEdit.i = to;
  touch();
  renderCol();
  renderBuild();
}

function removeCol() {
  current.rows[colEdit.r].splice(colEdit.i, 1);
  touch();
  closeCol();
  renderBuild();
}

// ---------- case picker ----------

function openPicker(mode) {
  pickerMode = mode;
  $('pickerSearch').value = '';
  renderPicker();
  $('picker').hidden = false;
  $('picker').scrollTop = 0;
}

function renderPicker() {
  const q = $('pickerSearch').value.trim().toLowerCase();
  const grid = $('pickerGrid');
  grid.replaceChildren();
  // cases kept only for older phone displays (kept: true) are not offered for new columns
  const hits = catalog.cases.filter(c => !c.kept && (!q || (c.name + ' ' + c.sub).toLowerCase().includes(q)));
  for (const c of hits) {
    grid.append(el('button', { class: 'pick-tile', onclick: () => pick(c) },
      photo(c), el('div', { class: 'nm', text: c.name }), el('div', { class: 'sb', text: c.sub })));
  }
  if (!hits.length) grid.append(el('p', { class: 'dim', text: 'No cases match.' }));
}

function pick(c) {
  if (pickerMode.type === 'add') {
    current.rows[pickerMode.r].push({ caseId: c.id, count: lastCount });
  } else {
    current.rows[pickerMode.r][pickerMode.i].caseId = c.id;
  }
  touch();
  $('picker').hidden = true;
  if (pickerMode.type === 'swap') renderCol();
  pickerMode = null;
  renderBuild();
}

// ---------- POS sign ----------

const POS_MAX = 1024;  // px, longest side kept on the phone (text has to stay readable in AR)
const POS_STEP = 2;    // inches per + or - tap
const POS_MIN = 4;
const POS_MAXW = 120;

// Reads the picked picture, shrinks it, and keeps it as PNG so the see-through parts survive.
function readPosImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const s = Math.min(1, POS_MAX / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * s));
      canvas.height = Math.max(1, Math.round(img.height * s));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve({ dataUrl: canvas.toDataURL('image/png'), aspect: img.height / img.width });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file could not be opened as a picture.')); };
    img.src = url;
  });
}

async function handlePosFile(file) {
  busy('Adding sign...');
  try {
    const { dataUrl, aspect } = await readPosImage(file);
    const keepWidth = current.pos && current.pos.width;
    const w = keepWidth || layoutDisplay(current, casesById).width || 24;
    current.pos = { dataUrl, aspect, width: clampPos(w) };
    touch();
    renderBuild();
    window.scrollTo(0, 0);
  } catch (e) {
    toast(e.message || String(e), 6000);
  } finally {
    busy(null);
  }
}

function clampPos(w) {
  return Math.max(POS_MIN, Math.min(POS_MAXW, Math.round(w * 10) / 10));
}

function changePosWidth(delta) {
  current.pos.width = clampPos(current.pos.width + delta);
  touch();
  renderBuild();
}

function fitPos() {
  const w = layoutDisplay(current, casesById).width;
  if (!w) return;
  current.pos.width = clampPos(w);
  touch();
  renderBuild();
}

function renderPos(lay) {
  const pos = current.pos;
  $('btnAddPos').hidden = !!pos;
  $('posCard').hidden = !pos;
  if (!pos) return;
  if ($('posImg').src !== pos.dataUrl) $('posImg').src = pos.dataUrl;
  const h = pos.width * pos.aspect;
  $('posDims').textContent = `${fmtIn(pos.width)} W × ${fmtIn(h)} H in` +
    (lay.boxes.length ? `, ${fmtIn(lay.height - h)} in off the floor` : ', add cases to place it');
  $('btnPosMinus').disabled = pos.width <= POS_MIN;
  $('btnPosPlus').disabled = pos.width >= POS_MAXW;
  $('btnPosFit').disabled = !lay.width || Math.abs(lay.width - pos.width) < 0.05;
}

// ---------- order ----------

const money = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

// order lines for the open display, phone-built or from the desktop
function currentLines() {
  return isDesktop(current) ? desktopOrderLines(current) : orderLines(current, casesById);
}

function openOrder() {
  const lines = currentLines();
  const box = $('orderLines');
  box.replaceChildren();
  for (const { c, cases } of lines) {
    const img = photo(c);
    img.alt = c.name; // no name on screen (Andrew's call), still read out by VoiceOver
    box.append(el('div', { class: 'order-line' }, img,
      el('div', { class: 'qty' }, el('b', { text: String(cases) }), el('small', { text: cases === 1 ? 'case' : 'cases' }))));
  }

  // the boxes show this display's own price, blank means the catalog's, shown as the hint
  const p = current.price || {};
  const hint = (vals) => {
    const set = [...new Set(vals.filter(v => v > 0).map(v => v.toFixed(2)))];
    return set.length === 1 ? set[0] : set.length ? 'varies' : 'none';
  };
  $('inUnitCost').value = p.unitCost != null ? p.unitCost : '';
  $('inUnitRetail').value = p.unitRetail != null ? p.unitRetail : '';
  $('inUnitCost').placeholder = hint(lines.map(l => catalogUnitCost(l.c, unitsPerCase(l.c, current))));
  $('inUnitRetail').placeholder = DEFAULT_UNIT_RETAIL.toFixed(2);
  // Bota: 3 units per case, baked in and not editable (Andrew 2026-11-27)
  const bota = !!current.bota;
  $('inUpc').disabled = bota;
  $('upcNote').hidden = !bota;
  $('inUpc').value = bota ? String(BOTA_UNITS) : (p.upc != null ? p.upc : '');
  const upcs = [...new Set(lines.map(l => l.c.upc).filter(v => v > 0))];
  $('inUpc').placeholder = upcs.length === 1 ? String(upcs[0]) : upcs.length ? 'varies' : 'none';
  renderOrderTotals();
  $('order').hidden = false;
  $('order').scrollTop = 0;
}

function renderOrderTotals() {
  const lines = currentLines();
  const t = orderTotals(lines, current);
  const rows = [
    ['Total cases', String(t.cases)],
    ['Store cost', money(t.cost)],
    ['Retail value', money(t.retail)]
  ];
  const box = $('orderTotals');
  box.replaceChildren();
  for (const [k, v] of rows) box.append(el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v }));
  box.append(el('div', { class: 'k big', text: 'Store profit' }), el('div', { class: 'v big', text: money(t.profit) }));
  if (t.unpriced) {
    // catalogs loaded before the Order screen have no prices, before units per case have no upc
    const oldCatalog = lines.some(l => l.c.cost === undefined || (!current.bota && l.c.upc === undefined));
    box.append(el('div', { class: 'warn', text: oldCatalog
      ? 'Load your catalog again (Displays, Update catalog) to bring in the desktop prices and units per case, or type them below.'
      : `${t.unpriced} SKU${t.unpriced === 1 ? ' is' : 's are'} missing a unit cost or units per case, left out of the money. Type them below or set them on the desktop.` }));
  }
  const pr = current.price;
  const own = !!pr && (pr.unitCost != null || pr.unitRetail != null || pr.upc != null);
  $('priceNote').textContent = own
    ? 'This display uses its own price. Blank boxes use the gray numbers.'
    : `Using the gray numbers: unit cost and units per case from the desktop catalog, store price ${money(DEFAULT_UNIT_RETAIL)}. Type here to change them for this display only.`;
  $('btnPriceReset').hidden = !own;
}

function priceInput(key, id) {
  const raw = $(id).value.trim();
  const v = raw === '' ? null : Number(raw);
  if (v != null && !(v >= 0)) return; // half-typed or negative, wait for a real number
  if (key === 'upc' && v != null && !(v >= 1)) return; // a case holds at least 1 unit
  // { unitCost, unitRetail, upc } only: case cost, margin or per-case retail from earlier versions is dropped
  const old = current.price || {};
  const keep = (k) => (old[k] != null ? old[k] : null);
  current.price = { unitCost: keep('unitCost'), unitRetail: keep('unitRetail'), upc: keep('upc'), [key]: v };
  if (current.price.unitCost == null && current.price.unitRetail == null && current.price.upc == null) current.price = null;
  touch();
  renderOrderTotals();
}

// ---------- AR ----------

async function handleAr() {
  busy('Building AR...');
  try {
    const { buildUsdz } = await import('./ar.js');
    const blob = await buildUsdz(current, catalog);
    if (arUrl) URL.revokeObjectURL(arUrl);
    arUrl = URL.createObjectURL(blob);
    const safe = current.name.replace(/[^\w\- ]+/g, '').trim() || 'display';
    arFile = new File([blob], safe + '.usdz', { type: 'model/vnd.usdz+zip' });
    // The order recap is drawn now, not on Send: Safari only opens the share sheet straight after a
    // tap, and decoding the photos first could take long enough for it to refuse.
    recapFile = null;
    try {
      const { buildRecap } = await import('./recap.js');
      const lines = currentLines();
      const size = isDesktop(current) ? current : layoutDisplay(current, casesById);
      const png = await buildRecap(current, lines, orderTotals(lines, current), catalog, size);
      recapFile = new File([png], safe + ' - order.png', { type: 'image/png' });
    } catch (e) {
      console.error(e); // the AR file still goes out on its own
    }
    // Pinch to resize is left on (Andrew, 2026-11-29): Quick Look sometimes misjudges the floor and
    // the display looks the wrong size, so he needs to correct it. Double tap snaps back to 100%.
    // Totals are a sign inside the model (ar.js), not Quick Look's banner, which did not show.
    $('arLink').href = arUrl;
    $('arSheet').hidden = false;
  } catch (e) {
    console.error(e);
    toast('Could not build AR: ' + (e && e.message ? e.message : e), 6000);
  } finally {
    busy(null);
  }
}

// Shares the AR file and the order recap together (Andrew 2026-12-10), or the AR file alone if the
// recap could not be drawn or this phone will not share two files at once.
async function shareAr() {
  if (!arFile) return;
  const can = (files) => !!(navigator.canShare && navigator.canShare({ files }));
  const files = recapFile && can([arFile, recapFile]) ? [arFile, recapFile] : [arFile];
  if (can(files)) {
    try { await navigator.share({ files, title: current.name }); } catch (e) { /* user cancelled */ }
  } else {
    toast('Sharing files is not available in this browser.');
  }
}

// ---------- save and restore phone displays (Andrew 2026-12-10) ----------

/* Phone displays live only in this app's storage, which iOS erases if the Home Screen icon is
   deleted. "Save my displays" writes them to one file, with every case they use and its photos, so
   "Restore displays" can bring them back on a fresh install or another phone, whatever catalog it
   has (keepPhoneDisplayCases does the matching). */
function saveDisplaysFile() {
  if (!displaysRead) { toast(READ_FAIL, 6000); return; }
  const mine = displays.filter(d => !isDesktop(d));
  if (!mine.length) { toast('No phone displays to save yet.'); return; }
  const used = new Map();
  const images = {};
  for (const d of mine) for (const row of d.rows) for (const col of row) {
    const c = casesById.get(col.caseId);
    if (!c || used.has(c.id)) continue;
    used.set(c.id, c);
    for (const face of ['front', 'side', 'back']) if (c[face] && catalog.images[c[face]]) images[c[face]] = catalog.images[c[face]];
  }
  const data = { kind: 'palletmaker-phone-displays', version: 1, savedAt: new Date().toISOString(), displays: mine, cases: [...used.values()], images };
  const date = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local
  const file = new File([JSON.stringify(data)], `PalletMaker phone displays ${date}.json`, { type: 'application/json' });
  // Straight from the tap, no waiting first: Safari only opens the share sheet right after a tap.
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: 'PalletMaker phone displays' }).catch(() => { /* cancelled */ });
  } else {
    const a = el('a', { href: URL.createObjectURL(file), download: file.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
}

async function handleRestoreFile(file) {
  busy('Restoring displays...');
  try {
    await ensureDisplays();
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { data = null; }
    if (!data || data.kind !== 'palletmaker-phone-displays' || !Array.isArray(data.displays)) {
      throw new Error(data && Array.isArray(data.itemTypes)
        ? 'That is a desktop Backup All file. Use Update catalog for it.'
        : 'That file is not a saved PalletMaker phone displays file.');
    }
    const incoming = data.displays.filter(d => d && d.id && !isDesktop(d) && Array.isArray(d.rows));
    if (!incoming.length) throw new Error('That file has no displays in it.');
    const cat = { ...catalog, cases: catalog.cases.slice(), images: { ...catalog.images } };
    const keep = keepPhoneDisplayCases(incoming, cat, { cases: data.cases || [], images: data.images || {} });
    // A display already on the phone (same id) is replaced by the file's copy, the rest are added.
    let added = 0, replaced = 0;
    for (const d of incoming) {
      deletedIds.delete(d.id);
      const i = displays.findIndex(x => x.id === d.id);
      if (i >= 0) { displays[i] = d; replaced++; } else { displays.push(d); added++; }
    }
    await kvSet('catalog', cat);
    setCatalog(cat);
    await kvSet('displays', displays);
    renderHome();
    toast(`Restored ${incoming.length} display${incoming.length === 1 ? '' : 's'}` +
      (replaced ? ` (${added} added, ${replaced} replaced)` : '') + keptText(keep) + '.', 6000);
  } catch (e) {
    toast(e.message || String(e), 6000);
  } finally {
    busy(null);
  }
}

// ---------- wiring ----------

function bind() {
  document.querySelectorAll('[data-action="load-catalog"]').forEach(b =>
    b.addEventListener('click', () => $('fileCatalog').click()));
  $('fileCatalog').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) handleCatalogFile(f);
  });
  $('btnSaveDisplays').addEventListener('click', saveDisplaysFile);
  $('btnRestoreDisplays').addEventListener('click', () => $('fileRestore').click());
  $('fileRestore').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) handleRestoreFile(f);
  });
  $('btnHideHint').addEventListener('click', () => {
    try { localStorage.setItem('pm_mobile_hint', '1'); } catch (e) { /* private mode */ }
    $('installHint').hidden = true;
  });

  $('btnNewDisplay').addEventListener('click', newDisplay);
  $('btnBack').addEventListener('click', () => { current = null; renderHome(); window.scrollTo(0, 0); });
  $('btnRename').addEventListener('click', () => {
    const name = prompt('Display name', current.name);
    if (name && name.trim()) { current.name = name.trim(); touch(); renderBuild(); }
  });
  $('btnAddRow').addEventListener('click', () => {
    backFlags().push(false);
    current.rows.push([]);
    touch();
    renderBuild();
    window.scrollTo(0, 0);
  });
  // rows[0] is the front, so a new front row goes at index 0 and the others move back one
  $('btnAddRowFront').addEventListener('click', () => {
    backFlags().unshift(false);
    current.rows.unshift([]);
    touch();
    renderBuild();
    window.scrollTo(0, document.body.scrollHeight);
  });
  $('btnAddPos').addEventListener('click', () => $('filePos').click());
  $('btnPosReplace').addEventListener('click', () => $('filePos').click());
  $('filePos').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) handlePosFile(f);
  });
  $('btnPosMinus').addEventListener('click', () => changePosWidth(-POS_STEP));
  $('btnPosPlus').addEventListener('click', () => changePosWidth(POS_STEP));
  $('btnPosFit').addEventListener('click', fitPos);
  $('btnPosRemove').addEventListener('click', () => {
    if (!confirm('Remove the POS sign from this display?')) return;
    current.pos = null;
    touch();
    renderBuild();
  });
  $('chkBota').addEventListener('change', (e) => { current.bota = e.target.checked; touch(); renderBuild(); });
  $('btnAr').addEventListener('click', handleAr);
  $('btnOrder').addEventListener('click', openOrder);
  $('btnOrderDone').addEventListener('click', () => { $('order').hidden = true; });
  $('inUnitCost').addEventListener('input', () => priceInput('unitCost', 'inUnitCost'));
  $('inUnitRetail').addEventListener('input', () => priceInput('unitRetail', 'inUnitRetail'));
  $('inUpc').addEventListener('input', () => priceInput('upc', 'inUpc'));
  $('btnPriceReset').addEventListener('click', () => {
    current.price = null;
    touch();
    openOrder();
  });

  $('btnMinus').addEventListener('click', () => changeCount(-1));
  $('btnPlus').addEventListener('click', () => changeCount(1));
  $('btnMoveLeft').addEventListener('click', () => moveCol(-1));
  $('btnMoveRight').addEventListener('click', () => moveCol(1));
  $('btnSwap').addEventListener('click', () => openPicker({ type: 'swap', r: colEdit.r, i: colEdit.i }));
  $('btnRemoveCol').addEventListener('click', removeCol);
  $('btnColDone').addEventListener('click', closeCol);
  $('colSheet').addEventListener('click', (e) => { if (e.target === $('colSheet')) closeCol(); });

  $('btnPickerCancel').addEventListener('click', () => { $('picker').hidden = true; pickerMode = null; });
  $('pickerSearch').addEventListener('input', renderPicker);

  $('toast').addEventListener('click', () => { $('toast').hidden = true; });
  $('btnShareAr').addEventListener('click', shareAr);
  $('btnArClose').addEventListener('click', () => { $('arSheet').hidden = true; });
  $('arSheet').addEventListener('click', (e) => { if (e.target === $('arSheet')) $('arSheet').hidden = true; });
}

async function start() {
  bind();
  try {
    setCatalog((await kvGet('catalog')) || null);
  } catch (e) {
    toast('This browser blocked saved data. Nothing will be kept. ' + (e && e.message ? e.message : ''), 8000);
  }
  // Read on its own: if it fails, ensureDisplays tries again before anything is saved over it.
  try {
    displays = (await kvGet('displays')) || [];
    displaysRead = true;
  } catch (e) {
    toast(READ_FAIL, 8000);
  }
  renderHome();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

start();
