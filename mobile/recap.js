/* Order recap picture, sent with the AR file (Andrew 2026-12-10): the Save or send button on the AR
   sheet shares the .usdz and this PNG together, so whoever gets the model also gets the order.

   A picture, not a PDF: drawn on the phone with no library and no signal, and Messages and Mail show
   it inline. White background so it reads on any screen and prints cleanly. Same numbers as the
   Order screen (layout.js orderLines / orderTotals, or desktop.js for a desktop display), with the
   product name under each photo: the Order screen shows none (Andrew's call), but the person this
   is sent to may not know the products by sight (Andrew, 2026-12-10). */

const W = 1080;            // px wide, a phone screen at 3x
const PAD = 56;
const PHOTO = 150;         // px square per product photo
const ROW = 190;           // px per product row
const MAX_AREA = 16e6;     // iOS refuses bigger canvases, a very long order is drawn smaller
const FONT = '-apple-system, "Segoe UI", Roboto, Arial, sans-serif';

const money = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const fmtIn = (n) => (Math.round(n * 10) / 10).toString();

/* display: the display. lines: [{ c, cases }] with c.name, c.front (image key), c.color.
   totals: orderTotals result. size: { width, depth, height } in inches. Resolves a PNG Blob. */
export async function buildRecap(display, lines, totals, catalog, size) {
  const photos = await Promise.all(lines.map(l => loadImage(l.c.front && catalog.images[l.c.front])));

  const headH = 250;
  const totalsH = 330 + (totals.unpriced ? 70 : 0);
  const H = headH + lines.length * ROW + totalsH + PAD;
  const scale = Math.min(1, Math.sqrt(MAX_AREA / (W * H)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(W * scale);
  canvas.height = Math.round(H * scale);
  const g = canvas.getContext('2d');
  g.scale(scale, scale);

  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, W, H);

  // header: name, date, size
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#9aa0ac';
  g.font = `600 30px ${FONT}`;
  g.fillText('ORDER RECAP', PAD, PAD + 30);
  g.fillStyle = '#14161a';
  g.font = `700 60px ${FONT}`;
  wrap(g, display.name, W - PAD * 2, 1).forEach(t => g.fillText(t, PAD, PAD + 104));
  g.fillStyle = '#555b66';
  g.font = `400 32px ${FONT}`;
  const when = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  g.fillText(`${when}  ·  ${fmtIn(size.width)} W × ${fmtIn(size.depth)} D × ${fmtIn(size.height)} H in`, PAD, PAD + 156);
  line(g, headH - 24);

  // one row per product: photo, name, cases
  lines.forEach((l, i) => {
    const y = headH + i * ROW;
    drawPhoto(g, photos[i], l.c.color, PAD, y, PHOTO);
    const textX = PAD + PHOTO + 32;
    const countW = 200;
    g.fillStyle = '#14161a';
    g.font = `600 36px ${FONT}`;
    const nameLines = wrap(g, l.c.name || 'Product', W - PAD - countW - textX, 3);
    const top = y + PHOTO / 2 - (nameLines.length * 44) / 2 + 32;
    nameLines.forEach((t, k) => g.fillText(t, textX, top + k * 44));
    g.textAlign = 'right';
    g.font = `700 64px ${FONT}`;
    g.fillText(String(l.cases), W - PAD, y + PHOTO / 2 + 14);
    g.font = `400 28px ${FONT}`;
    g.fillStyle = '#555b66';
    g.fillText(l.cases === 1 ? 'case' : 'cases', W - PAD, y + PHOTO / 2 + 52);
    g.textAlign = 'left';
    if (i < lines.length - 1) line(g, y + ROW - 20, '#eceef2');
  });

  // totals, as the Order screen
  let y = headH + lines.length * ROW + 10;
  line(g, y);
  y += 70;
  const rows = [['Total cases', String(totals.cases)], ['Store cost', money(totals.cost)], ['Retail value', money(totals.retail)]];
  for (const [k, v] of rows) {
    g.fillStyle = '#555b66';
    g.font = `400 36px ${FONT}`;
    g.fillText(k, PAD, y);
    g.fillStyle = '#14161a';
    g.textAlign = 'right';
    g.font = `600 36px ${FONT}`;
    g.fillText(v, W - PAD, y);
    g.textAlign = 'left';
    y += 62;
  }
  y += 18;
  g.fillStyle = '#14161a';
  g.font = `700 46px ${FONT}`;
  g.fillText('Store profit', PAD, y);
  g.fillStyle = '#15803d';
  g.textAlign = 'right';
  g.fillText(money(totals.profit), W - PAD, y);
  g.textAlign = 'left';
  if (totals.unpriced) {
    y += 64;
    g.fillStyle = '#b45309';
    g.font = `400 30px ${FONT}`;
    g.fillText(`${totals.unpriced} product${totals.unpriced === 1 ? ' has' : 's have'} no price yet, left out of the money.`, PAD, y);
  }

  return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not draw the order recap.'))), 'image/png'));
}

function line(g, y, color = '#d9dce2') {
  g.fillStyle = color;
  g.fillRect(PAD, y, W - PAD * 2, 2);
}

// photo fitted inside a square (no cropping), or the product colour when there is no photo
function drawPhoto(g, img, color, x, y, s) {
  g.fillStyle = '#f3f4f6';
  g.fillRect(x, y, s, s);
  if (img) {
    const k = Math.min(s / img.width, s / img.height);
    const w = img.width * k, h = img.height * k;
    g.drawImage(img, x + (s - w) / 2, y + (s - h) / 2, w, h);
  } else {
    g.fillStyle = color || '#888888';
    g.fillRect(x + 20, y + 20, s - 40, s - 40);
  }
}

// splits text into at most `max` lines that fit `width`, the last one cut with an ellipsis
function wrap(g, text, width, max) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? cur + ' ' + w : w;
    if (g.measureText(next).width <= width || !cur) cur = next;
    else { out.push(cur); cur = w; }
  }
  if (cur) out.push(cur);
  if (out.length > max) {
    out.length = max;
    let last = out[max - 1] + '…';
    while (last.length > 1 && g.measureText(last).width > width) last = last.slice(0, -2) + '…';
    out[max - 1] = last;
  }
  return out;
}

function loadImage(url) {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
