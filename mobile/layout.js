/* Turns a phone display (rows of columns) into boxes at real positions, in inches.
   Used by the build screen (size readout, warnings) and by ar.js (the AR model).

   Display format, phone only:
     { id, name, bota: true|false, rows: [ [ { caseId, count }, ... ], ... ],
       pos: null | { dataUrl, aspect, width },
       price: null | { unitCost, unitRetail, upc },  (this display's own unit cost $, store
                                         price per unit $ and units per case, a null field
                                         falls back to the catalog), updatedAt }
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

   Every box carries its own w/h/d plus `c` (the catalog case, for photos and colour).
   Axes: x to the right, y up, z toward the viewer (front). Origin at floor level, centered. */

export const BOTA_UNITS = 3;

export function layoutDisplay(display, casesById) {
  const bota = !!display.bota;
  const rows = [];
  let missing = 0;
  let needsReload = 0;

  for (const row of display.rows) {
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
    rows.push({ cols, width, depth });
  }

  const width = rows.reduce((m, r) => Math.max(m, r.width), 0);
  const depth = rows.reduce((s, r) => s + r.depth, 0);

  const boxes = [];
  let caseCount = 0;
  let unitCount = 0;
  let height = 0;
  let rowFront = depth / 2;
  for (const r of rows) {
    let x = -r.width / 2;
    for (const { c, count, units, slot } of r.cols) {
      const cx = x + slot / 2;
      for (let k = 0; k < count; k++) {
        boxes.push({ c, w: c.w, h: c.h, d: c.d, x: cx, y: c.h * k + c.h / 2, z: rowFront - c.d / 2 });
      }
      caseCount += count;
      let top = c.h * count;
      if (units) {
        for (let j = 0; j < BOTA_UNITS; j++) {
          boxes.push({ c, w: c.uw, h: c.uh, d: c.ud, x: cx + (j - (BOTA_UNITS - 1) / 2) * c.uw, y: top + c.uh / 2, z: rowFront - c.ud / 2 });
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
    sign = { w, h, x: 0, y: height + h / 2, z: -depth / 2 };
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

export function countText(lay) {
  const cases = `${lay.caseCount} case${lay.caseCount === 1 ? '' : 's'}`;
  return lay.unitCount ? `${cases} + ${lay.unitCount} units` : cases;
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

/* The catalog's store retail price for one unit: the desktop's cost / (1 - margin) per case
   (cases.js, itemTypes.js, margin capped at 99.99 % like there), split over the units in a case.
   So with no typed prices the retail per case always equals the desktop's, whatever the units.
   Null when the desktop has no cost or margin. typeof check because null >= 0 is true in JS. */
export function catalogUnitRetail(c, upc) {
  if (!(c.cost > 0) || typeof c.margin !== 'number' || !(c.margin >= 0) || !(upc > 0)) return null;
  return c.cost / (1 - Math.min(c.margin, 99.99) / 100) / upc;
}

/* The catalog's unit cost: the desktop's cost per case split over the units in a case
   (Bota $45 / 3 = $15). Null when the desktop has no cost. */
export function catalogUnitCost(c, upc) {
  return c.cost > 0 && upc > 0 ? c.cost / upc : null;
}

/* Money for the order, all per unit (Andrew 2026-11-27): unit cost (what the store pays for one
   unit), store price per unit (what it charges for one) and units per case come from the
   display's own price when set (his option 2), else from the catalog. Each falls back on its
   own, so a typed unit cost keeps the catalog store price. Per case = per unit x units per case,
   so profit per case = (store price - unit cost) x units. A line missing any of the three is
   left out of the money and counted in `unpriced`. */
export function orderTotals(lines, display) {
  const p = display.price || {};
  let cases = 0, cost = 0, retail = 0, unpriced = 0;
  for (const { c, cases: n } of lines) {
    cases += n;
    const upc = unitsPerCase(c, display);
    const unitCost = p.unitCost != null ? p.unitCost : catalogUnitCost(c, upc);
    const unit = p.unitRetail != null ? p.unitRetail : catalogUnitRetail(c, upc);
    if (!(unitCost > 0) || !(upc > 0) || !(unit > 0)) { unpriced++; continue; }
    cost += n * unitCost * upc;
    retail += n * unit * upc;
  }
  return { cases, cost, retail, profit: retail - cost, unpriced };
}
