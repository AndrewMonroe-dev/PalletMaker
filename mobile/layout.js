/* Turns a phone display (rows of columns) into boxes at real positions, in inches.
   Used by the build screen (size readout, warnings) and by ar.js (the AR model).

   Display format, phone only:
     { id, name, bota: true|false, rows: [ [ { caseId, count }, ... ], ... ],
       pos: null | { dataUrl, aspect, width },
       price: null | { unitCost, unitRetail, upc },  (this display's own unit cost $, store
                                         price per unit $ and units per case, a null field
                                         falls back to the catalog, store price to $19.99),
                                         updatedAt }
   rows[0] is the FRONT row. Each row is a left-to-right line of columns. Each column is one case
   stacked `count` high.

   Placement rules (agreed with Andrew 2026-11-27): product is stacked straight on a flat surface,
   no pallet. Columns in a row sit flush side by side and the row is centered left to right. Rows
   sit flush behind each other. A row is as deep as its deepest case, and every column is pushed
   to the FRONT edge of its row.

   Bota switch (display-wide, Andrew 2026-11-27): his Bota catalog entries only have unit photos,
   and a real Bota display has 3 open units side by side on top of every stack, same product as
   the cases below. With `bota` on, each column gets those 3 units at real unit size, centered on
   the column and flush with its front. When 3 units are wider than the case, the column takes
   the units' width so neighbouring units never overlap (the cases below get a gap instead).

   POS sign (Andrew 2026-11-27): one optional transparent PNG per display, standing upright like
   the desktop's image panels. Centered left to right, bottom resting on the tallest point of the
   display, flush with the back edge so the product stays in front of it. `width` is in inches
   (starts at the display's width, then + and - on the build screen), height = width x `aspect`
   (the picture's own height / width). Counted in the overall height.

   Two-sided (Andrew 2026-11-29, his pick "flip a row"): `back: [bool, ...]` runs alongside `rows`,
   true for a row that faces the back. Missing or short means facing front. A back row turns round:
   its columns sit flush with the BACK edge of the row, Bota units flush with the back of their
   column, and the box carries `flip` so ar.js puts the front photo on the back face. Columns keep
   their left-to-right order as seen from the front. With any back row the POS sign stands in the
   middle front to back (`sign.twoSided`, ar.js draws it back to back so both sides read).

   Every box carries its own w/h/d plus `c` (the catalog case, for photos and colour).
   Axes: x to the right, y up, z toward the viewer (front). Origin at floor level, centered. */

export const BOTA_UNITS = 3;

export function facesBack(display, r) {
  return !!(display.back && display.back[r]);
}

export function isTwoSided(display) {
  return display.rows.some((_, r) => facesBack(display, r));
}

export function layoutDisplay(display, casesById) {
  const bota = !!display.bota;
  const rows = [];
  let missing = 0;
  let needsReload = 0;

  display.rows.forEach((row, ri) => {
    const cols = [];
    for (const col of row) {
      const c = casesById.get(col.caseId);
      if (!c) { missing++; continue; }
      const hasUnit = c.uw > 0 && c.ud > 0 && c.uh > 0;
      if (bota && !hasUnit) needsReload++;
      const units = bota && hasUnit;
      const slot = units ? Math.max(c.w, BOTA_UNITS * c.uw) : c.w;
      const depth = units ? Math.max(c.d, c.ud) : c.d;
      cols.push({ c, count: col.count, units, slot, depth });
    }
    const width = cols.reduce((s, k) => s + k.slot, 0);
    const depth = cols.reduce((m, k) => Math.max(m, k.depth), 0);
    rows.push({ cols, width, depth, flip: facesBack(display, ri) });
  });

  const width = rows.reduce((m, r) => Math.max(m, r.width), 0);
  const depth = rows.reduce((s, r) => s + r.depth, 0);

  const boxes = [];
  let caseCount = 0;
  let unitCount = 0;
  let height = 0;
  let rowFront = depth / 2;
  for (const r of rows) {
    let x = -r.width / 2;
    const flip = r.flip;
    const rowBack = rowFront - r.depth;
    // centre of something `dd` deep pushed to the row's front edge, or its back edge when flipped
    const zAt = (dd) => flip ? rowBack + dd / 2 : rowFront - dd / 2;
    for (const { c, count, units, slot } of r.cols) {
      const cx = x + slot / 2;
      for (let k = 0; k < count; k++) {
        boxes.push({ c, w: c.w, h: c.h, d: c.d, x: cx, y: c.h * k + c.h / 2, z: zAt(c.d), flip });
      }
      caseCount += count;
      let top = c.h * count;
      if (units) {
        for (let j = 0; j < BOTA_UNITS; j++) {
          boxes.push({ c, w: c.uw, h: c.uh, d: c.ud, x: cx + (j - (BOTA_UNITS - 1) / 2) * c.uw, y: top + c.uh / 2, z: zAt(c.ud), flip });
        }
        unitCount += BOTA_UNITS;
        top += c.uh;
      }
      height = Math.max(height, top);
      x += slot;
    }
    rowFront -= r.depth;
  }

  let sign = null;
  const pos = display.pos;
  if (pos && pos.dataUrl && boxes.length) {
    const w = pos.width > 0 ? pos.width : width;
    const h = w * pos.aspect;
    const twoSided = rows.some(r => r.flip);
    sign = { w, h, x: 0, y: height + h / 2, z: twoSided ? 0 : -depth / 2, twoSided };
    height += h;
  }

  return { boxes, sign, width, depth, height, caseCount, unitCount, missing, needsReload };
}

export function displayWarnings(lay) {
  const out = [];
  if (lay.missing) {
    out.push(`${lay.missing} column${lay.missing === 1 ? ' uses a case' : 's use cases'} no longer in your catalog. Left out of the size and AR. Swap or remove ${lay.missing === 1 ? 'it' : 'them'}.`);
  }
  if (lay.needsReload) {
    out.push('Load your catalog again (Displays, Update catalog) so the app knows each unit\'s size. Bota units are left off until then.');
  }
  return out;
}

/* Everything reads in whole cases (Andrew 2026-12-10, was "12 cases + 36 units"): the 3 Bota units
   on a column are one more case, as on the Order screen. A desktop display counts its order lines,
   which already round each product up to whole cases (desktop.js). */
export function countText(lay) {
  const n = Array.isArray(lay.skus)
    ? lay.skus.reduce((sum, s) => sum + s.cases, 0)
    : lay.caseCount + Math.ceil((lay.unitCount || 0) / BOTA_UNITS);
  return `${n} case${n === 1 ? '' : 's'}`;
}

export function fmtIn(n) {
  return (Math.round(n * 10) / 10).toString();
}

/* Order screen (Andrew 2026-11-27): displays are always ordered in whole cases. Each stacked case
   is 1 case. With Bota on, the 3 open units on top of a column are 1 more case (3 units = one
   Bota case). The same case in several columns adds up to one line. Front row first. */
export function orderLines(display, casesById) {
  const bota = !!display.bota;
  const byId = new Map();
  for (const row of display.rows) {
    for (const col of row) {
      const c = casesById.get(col.caseId);
      if (!c) continue;
      const units = bota && c.uw > 0 && c.ud > 0 && c.uh > 0;
      const line = byId.get(c.id) || { c, cases: 0 };
      line.cases += col.count + (units ? 1 : 0);
      byId.set(c.id, line);
    }
  }
  return [...byId.values()];
}

/* Units in one case for the money (Andrew 2026-11-27). Bota on: always 3, baked in. Otherwise the
   display's own number when typed, else the desktop item type's unitsPerCase. Null when unknown. */
export function unitsPerCase(c, display) {
  if (display.bota) return BOTA_UNITS;
  const own = display.price && display.price.upc;
  if (own > 0) return own;
  return c.upc > 0 ? c.upc : null;
}

/* Store price per unit when the display has none typed (Andrew 2026-11-28): $19.99, shown as the
   box's hint and used in the money, so what the box shows is what is counted. Replaced the
   desktop's cost / (1 - margin), which gave $21.43 for Bota. */
export const DEFAULT_UNIT_RETAIL = 19.99;

/* The catalog's unit cost: the desktop's cost per case split over the units in a case
   (Bota $45 / 3 = $15). Null when the desktop has no cost. */
export function catalogUnitCost(c, upc) {
  return c.cost > 0 && upc > 0 ? c.cost / upc : null;
}

/* Money for the order, all per unit (Andrew 2026-11-27): unit cost (what the store pays for one
   unit), store price per unit (what it charges for one) and units per case come from the
   display's own price when set (his option 2), else unit cost and units per case from the
   catalog and store price DEFAULT_UNIT_RETAIL. Each falls back on its own. Per case = per unit x units per case,
   so profit per case = (store price - unit cost) x units. A line missing any of the three is
   left out of the money and counted in `unpriced`. */
export function orderTotals(lines, display) {
  const p = display.price || {};
  let cases = 0, cost = 0, retail = 0, unpriced = 0;
  for (const { c, cases: n } of lines) {
    cases += n;
    const upc = unitsPerCase(c, display);
    const unitCost = p.unitCost != null ? p.unitCost : catalogUnitCost(c, upc);
    const unit = p.unitRetail != null ? p.unitRetail : DEFAULT_UNIT_RETAIL;
    if (!(unitCost > 0) || !(upc > 0) || !(unit > 0)) { unpriced++; continue; }
    cost += n * unitCost * upc;
    retail += n * unit * upc;
  }
  return { cases, cost, retail, profit: retail - cost, unpriced };
}
