/* Turns a phone display (rows of columns) into boxes at real positions, in inches.
   Used by the build screen (size readout, warnings) and by ar.js (the AR model).

   Display format, phone only:
     { id, name, rows: [ [ { caseId, count }, ... ], ... ], updatedAt }
   rows[0] is the FRONT row. Each row is a left-to-right line of columns. Each column is one case
   stacked `count` high.

   Placement rules (agreed with Andrew 2026-11-27): product is stacked straight on a flat surface,
   no pallet. Columns in a row sit flush side by side and the row is centered left to right. Rows
   sit flush behind each other. A row is as deep as its deepest case, and every column is pushed
   to the FRONT edge of its row.

   Axes: x to the right, y up, z toward the viewer (front). Origin at floor level, centered. */

export function layoutDisplay(display, casesById) {
  const rows = [];
  let missing = 0;

  for (const row of display.rows) {
    const cols = [];
    for (const col of row) {
      const c = casesById.get(col.caseId);
      if (!c) { missing++; continue; }
      cols.push({ c, count: col.count });
    }
    const width = cols.reduce((s, k) => s + k.c.w, 0);
    const depth = cols.reduce((m, k) => Math.max(m, k.c.d), 0);
    rows.push({ cols, width, depth });
  }

  const width = rows.reduce((m, r) => Math.max(m, r.width), 0);
  const depth = rows.reduce((s, r) => s + r.depth, 0);

  const boxes = [];
  let caseCount = 0;
  let height = 0;
  let rowFront = depth / 2;
  for (const r of rows) {
    let x = -r.width / 2;
    for (const { c, count } of r.cols) {
      const cx = x + c.w / 2;
      const cz = rowFront - c.d / 2;
      for (let k = 0; k < count; k++) {
        boxes.push({ c, x: cx, y: c.h * k + c.h / 2, z: cz });
      }
      caseCount += count;
      height = Math.max(height, c.h * count);
      x += c.w;
    }
    rowFront -= r.depth;
  }

  return { boxes, width, depth, height, caseCount, missing };
}

export function displayWarnings(lay) {
  if (!lay.missing) return [];
  return [`${lay.missing} column${lay.missing === 1 ? ' uses a case' : 's use cases'} no longer in your catalog. Left out of the size and AR. Swap or remove ${lay.missing === 1 ? 'it' : 'them'}.`];
}

export function fmtIn(n) {
  return (Math.round(n * 10) / 10).toString();
}
