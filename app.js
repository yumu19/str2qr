import { QrCode, QrSegment } from './vendor/qrcodegen.js';

const source = document.querySelector('#source');
const slider = document.querySelector('#progress');
const download = document.querySelector('#download');
const share = document.querySelector('#share');
const progressValue = document.querySelector('#progress-value');
const byteCount = document.querySelector('#byte-count');
const inputError = document.querySelector('#input-error');
const empty = document.querySelector('#empty');
const excerpt = document.querySelector('#excerpt');
const stage = document.querySelector('#stage');
const canvas = document.querySelector('#canvas');
const context = canvas.getContext('2d');
const mask = document.createElement('canvas');
const maskContext = mask.getContext('2d', { willReadFrequently: true });

const MAX_BYTES = 2330;
const QUIET_ZONE = 4;
const TEXT_COLOR = '#25211e';
const GRID_END = .1;
const SLIDE_END = .4;
const FINDER_READY = .8;
const SCAN_START = .9;
const TEXT_FADE_END = .16;
const FONT_FAMILY = '"M PLUS Rounded 1c", "Hiragino Maru Gothic ProN", sans-serif';
const encoder = new TextEncoder();
const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('ja', { granularity: 'grapheme' })
  : null;

let qr = null;
let geometry;
let frame;

function previewFont(size) {
  return `400 ${size}px ${FONT_FAMILY}`;
}

function wrapText(paragraphs, maxWidth) {
  const lines = [];
  for (const paragraph of paragraphs) {
    let line = [];
    let lineWidth = 0;
    for (const character of paragraph) {
      const advance = maskContext.measureText(character).width;
      if (line.length && lineWidth + advance > maxWidth) {
        lines.push(line);
        line = [];
        lineWidth = 0;
      }
      line.push({ character, advance });
      lineWidth += advance;
    }
    lines.push(line);
  }
  return lines;
}

function layoutText(value, width, height, side) {
  mask.width = width;
  mask.height = height;
  const paragraphs = value.split('\n').map(paragraph => segmenter
    ? Array.from(segmenter.segment(paragraph), item => item.segment)
    : Array.from(paragraph));
  const maxWidth = width * .86;
  const maxHeight = height * .75;

  let size = Math.max(11, Math.min(72, Math.floor(width * .14)));
  let lines;
  let lineHeight;
  while (true) {
    maskContext.font = previewFont(size);
    lineHeight = size * 1.32;
    lines = wrapText(paragraphs, maxWidth);
    const shortLineWrapped = paragraphs.length === 1 && paragraphs[0].length <= 12 && lines.length > 1;
    if ((!shortLineWrapped && lines.length * lineHeight <= maxHeight) || size === 11) break;
    size = Math.max(11, Math.floor(size * .86));
  }

  const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
  const clipped = lines.length > maxLines;
  if (clipped) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = [{ character: '…', advance: maskContext.measureText('…').width }];
  }

  const glyphs = [];
  for (const [index, line] of lines.entries()) {
    const y = height / 2 + (index - (lines.length - 1) / 2) * lineHeight;
    const lineWidth = line.reduce((sum, glyph) => sum + glyph.advance, 0);
    let x = (width - lineWidth) / 2;
    for (const { character, advance } of line) {
      glyphs.push({ character, x: x + advance / 2, y });
      x += advance;
    }
  }

  const columns = Math.ceil(Math.sqrt(glyphs.length || 1));
  const rows = Math.ceil(glyphs.length / columns);
  const cell = side / columns;
  for (const [i, glyph] of glyphs.entries()) {
    const row = Math.floor(i / columns);
    const rowLength = Math.min(columns, glyphs.length - row * columns);
    glyph.gridX = width / 2 + (i % columns - (rowLength - 1) / 2) * cell;
    glyph.gridY = height / 2 + (row - (rows - 1) / 2) * cell;
  }
  return { glyphs, size, gridSize: cell * .85, clipped };
}

function drawGlyphs(ctx, layout, fraction) {
  const { glyphs, size, gridSize } = layout;
  // Separate rows before bringing distant letters into the same column.
  const across = smoothStep(glyphs.length > 2 ? fraction ** 1.4 : fraction);
  const down = smoothStep(fraction / .68);
  const fontSize = size + (gridSize - size) * across;
  ctx.fillStyle = TEXT_COLOR;
  ctx.font = previewFont(fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const glyph of glyphs) {
    const x = glyph.x + (glyph.gridX - glyph.x) * across;
    const y = glyph.y + (glyph.gridY - glyph.y) * down;
    ctx.fillText(glyph.character, x, y);
  }
}

// Thin the rendered glyphs from alternating sides without breaking connections
// or erasing endpoints (Zhang–Suen thinning).
function thinGlyphs(ink, width, active) {
  let changed;
  do {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      const remove = [];
      for (const i of active) {
        if (!ink[i]) continue;
        const n = ink[i - width], ne = ink[i - width + 1];
        const e = ink[i + 1], se = ink[i + width + 1];
        const s = ink[i + width], sw = ink[i + width - 1];
        const w = ink[i - 1], nw = ink[i - width - 1];
        const count = n + ne + e + se + s + sw + w + nw;
        if (count < 2 || count > 6) continue;
        const starts = (!n && ne) + (!ne && e) + (!e && se) + (!se && s)
          + (!s && sw) + (!sw && w) + (!w && nw) + (!nw && n);
        if (starts !== 1) continue;
        const protectedEdge = pass === 0
          ? (n && e && s) || (e && s && w)
          : (n && e && w) || (n && s && w);
        if (!protectedEdge) remove.push(i);
      }
      for (const i of remove) ink[i] = 0;
      if (remove.length) changed = true;
    }
  } while (changed);
}

function traceStrokes(width, height) {
  const pixels = maskContext.getImageData(0, 0, width, height).data;
  const ink = new Uint8Array(width * height);
  const active = [];
  for (let i = width + 1; i < ink.length - width - 1; i++) {
    if (pixels[i * 4 + 3] > 100 && i % width && i % width !== width - 1) {
      ink[i] = 1;
      active.push(i);
    }
  }
  thinGlyphs(ink, width, active);

  // Skip diagonal shortcuts around corners. Each edge belongs to one stroke.
  const graph = new Map();
  for (const i of active) {
    if (!ink[i]) continue;
    const neighbors = new Set();
    for (const dx of [-1, 1]) {
      if (ink[i + dx]) neighbors.add(i + dx);
      for (const dy of [-width, width]) {
        if (!ink[i + dx] && !ink[i + dy] && ink[i + dx + dy]) neighbors.add(i + dx + dy);
      }
    }
    if (ink[i - width]) neighbors.add(i - width);
    if (ink[i + width]) neighbors.add(i + width);
    graph.set(i, neighbors);
  }

  const strokes = [];
  const junctions = new Set();
  const endpoints = new Set();
  for (const [i, neighbors] of graph) {
    if (neighbors.size === 1) endpoints.add(i);
    if (neighbors.size !== 2) junctions.add(i);
    if (!neighbors.size) strokes.push([i]);
  }
  // Start at endpoints and forks, then trace any remaining closed loops.
  for (const starts of [junctions, graph.keys()]) {
    for (const start of starts) {
      while (graph.get(start).size) {
        const line = [start];
        let current = start;
        do {
          const next = graph.get(current).values().next().value;
          graph.get(current).delete(next);
          graph.get(next).delete(current);
          line.push(next);
          current = next;
        } while (!junctions.has(current) && graph.get(current).size);
        strokes.push(line);
      }
    }
  }

  const radius = Math.max(.55, active.length / (2 * Math.max(1, graph.size)));
  const lines = strokes.map(indices =>
    indices.map(i => ({ x: i % width + .5, y: Math.floor(i / width) + .5, endpoint: endpoints.has(i) })));
  return { lines, radius };
}

// A balanced k-d tree keeps exact nearest-neighbor searches local even for dense QR codes.
function spatialIndex(points, axis = 'x') {
  if (!points.length) return null;
  points.sort((a, b) => a[axis] - b[axis]);
  const middle = Math.floor(points.length / 2);
  const next = axis === 'x' ? 'y' : 'x';
  return {
    point: points[middle],
    axis,
    left: spatialIndex(points.slice(0, middle), next),
    right: spatialIndex(points.slice(middle + 1), next),
  };
}

function nearest(index, origin) {
  let best;
  let bestDistance = Infinity;
  function visit(node) {
    if (!node) return;
    const { point, axis, left, right } = node;
    const dx = origin.x - point.x;
    const dy = origin.y - point.y;
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      best = point;
      bestDistance = distance;
    }
    const delta = origin[axis] - point[axis];
    visit(delta < 0 ? left : right);
    if (delta * delta < bestDistance) visit(delta < 0 ? right : left);
  }
  visit(index);
  return best;
}

function endpointRays(lines) {
  const rays = [];
  for (const points of lines) {
    for (const index of [0, points.length - 1]) {
      const origin = points[index];
      if (!origin.endpoint) continue;
      const span = Math.min(5, points.length - 1);
      const inside = points[index === 0 ? span : points.length - 1 - span];
      const dx = origin.x - inside.x;
      const dy = origin.y - inside.y;
      if (dx || dy) rays.push({ origin, dx, dy });
    }
  }
  return rays;
}

// Walk clockwise around the centerline of the 7×7 finder, in units of one side.
function framePoint(cx, cy, half, position) {
  const side = (Math.floor(position) % 4 + 4) % 4;
  const offset = (2 * (position - Math.floor(position)) - 1) * half;
  switch (side) {
    case 0: return { x: cx + offset, y: cy - half };
    case 1: return { x: cx + half, y: cy + offset };
    case 2: return { x: cx - offset, y: cy + half };
    default: return { x: cx - half, y: cy - offset };
  }
}

function findContact(cx, cy, half, inkIndex, rays, maxDistance = Infinity) {
  let best = null;
  for (const { origin, dx, dy } of rays) {
    // Intersect the outward tangent ray with each edge, without steering it.
    for (let side = 0; side < 4; side++) {
      const a = framePoint(cx, cy, half, side);
      const b = framePoint(cx, cy, half, side + 1);
      const vertical = a.x === b.x;
      const component = vertical ? dx : dy;
      if (!component) continue;
      const t = (vertical ? a.x - origin.x : a.y - origin.y) / component;
      if (t <= 0) continue;
      const x = origin.x + dx * t;
      const y = origin.y + dy * t;
      const u = vertical ? (y - a.y) / (b.y - a.y) : (x - a.x) / (b.x - a.x);
      if (u < 0 || u > 1) continue;
      const distance = Math.hypot(dx, dy) * t;
      if (distance > maxDistance || (best && distance >= best.distance)) continue;
      const direction = dx * (b.x - a.x) + dy * (b.y - a.y) < 0 ? -1 : 1;
      best = { origin, x, y, distance, start: side + u, direction };
    }
  }
  if (best) return { cx, cy, ...best };

  // Closed glyphs and isolated dots may have no usable outward ray.
  // Move a single point to the frame without drawing a connecting branch.
  const origin = nearest(inkIndex, { x: cx, y: cy });
  const start = Math.abs(origin.x - cx) > Math.abs(origin.y - cy)
    ? (origin.x > cx ? 1.5 : 3.5) : (origin.y > cy ? 2.5 : .5);
  return { cx, cy, origin, start, direction: 1, ...framePoint(cx, cy, half, start) };
}

// A straight extension can supply several nearby islands along the same ray.
function traceRay(ray, grid, left, top, step) {
  const { origin, dx, dy } = ray;
  let column = Math.floor((origin.x - left) / step);
  let row = Math.floor((origin.y - top) / step);
  const sx = Math.sign(dx);
  const sy = Math.sign(dy);
  const speed = Math.hypot(dx, dy);
  const deltaX = dx ? step / Math.abs(dx) : Infinity;
  const deltaY = dy ? step / Math.abs(dy) : Infinity;
  let nextX = dx ? (left + (column + (dx > 0 ? 1 : 0)) * step - origin.x) / dx : Infinity;
  let nextY = dy ? (top + (row + (dy > 0 ? 1 : 0)) * step - origin.y) / dy : Infinity;
  let t = 0;
  while (grid[row]?.[column] !== undefined && t * speed < 4 * step) {
    const cell = grid[row][column];
    if (cell?.finder) break;
    if (cell) {
      const middle = (t + Math.min(nextX, nextY)) / 2;
      const distance = middle * speed;
      if (!cell.hit || distance < cell.hit.distance) {
        cell.hit = { origin, distance, x: origin.x + dx * middle, y: origin.y + dy * middle };
      }
    }
    t = Math.min(nextX, nextY);
    if (nextX === t) {
      column += sx;
      nextX += deltaX;
    }
    if (nextY === t) {
      row += sy;
      nextY += deltaY;
    }
  }
}

function connectedCells(start) {
  const cells = [start];
  start.visited = true;
  for (const cell of cells) {
    for (const neighbor of cell.neighbors) {
      if (neighbor.visited) continue;
      neighbor.visited = true;
      cells.push(neighbor);
    }
  }
  return cells;
}

function makePaths(grid, inkIndex) {
  const paths = [];
  for (const cell of grid.flat()) {
    if (!cell || cell.finder || cell.visited) continue;
    const cells = connectedCells(cell);
    // A disconnected island without a tangent contact takes one moving
    // seed from the nearest stroke, never a separate particle for each cell.
    let seeds = cells.filter(item => item.hit);
    if (!seeds.length) {
      let closest = Infinity;
      for (const item of cells) {
        const origin = nearest(inkIndex, item);
        const distance = Math.hypot(origin.x - item.x, origin.y - item.y);
        if (distance < closest) {
          closest = distance;
          item.origin = origin;
          seeds = [item];
        }
      }
    }
    const ordered = seeds.slice();
    for (const seed of seeds) seed.depth = 0;
    // Extend through touching black cells only. Each child starts precisely
    // when its parent's tip reaches the shared turn.
    for (const parent of ordered) {
      for (const next of parent.neighbors) {
        if (next.depth !== undefined) continue;
        next.parent = parent;
        next.depth = parent.depth + 1;
        ordered.push(next);
      }
    }
    paths.push({ seeds, ordered, depth: ordered.at(-1).depth });
  }
  return paths;
}

function smoothStep(value) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

// Slide an entire curve across its short axis to meet a nearby parallel QR run.
function alignStroke(points, grid, left, top, step) {
  const middle = points[Math.floor(points.length / 2)];
  const first = points[0];
  const last = points.at(-1);
  const horizontal = Math.abs(last.x - first.x) >= Math.abs(last.y - first.y);
  const row = Math.floor((middle.y - top) / step);
  const column = Math.floor((middle.x - left) / step);
  let best = Infinity;
  let shift = 0;
  for (let i = row - 2; i <= row + 2; i++) {
    for (let j = column - 2; j <= column + 2; j++) {
      const cell = grid[i]?.[j];
      if (!cell || cell.finder) continue;
      const dx = cell.x - middle.x;
      const dy = cell.y - middle.y;
      const across = horizontal ? dy : dx;
      const along = horizontal ? dx : dy;
      if (Math.abs(across) > 1.5 * step || Math.abs(along) > step) continue;
      const parallel = cell.neighbors.some(other =>
        horizontal ? other.y === cell.y : other.x === cell.x);
      const cost = Math.hypot(across, along) + (parallel ? 0 : step);
      if (cost < best) {
        best = cost;
        shift = across;
      }
    }
  }
  const dx = horizontal ? 0 : shift;
  const dy = horizontal ? shift : 0;
  for (const point of points) {
    point.x += dx;
    point.y += dy;
  }
  return { points, dx, dy };
}

function buildGeometry() {
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (!width || !height) return;

  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  geometry = { width, height };
  if (!qr) return;

  const modules = qr.size + QUIET_ZONE * 2;
  const modulePixels = Math.max(1, Math.floor(Math.min(canvas.width, canvas.height) * .88 / modules));
  const moduleSize = modulePixels / dpr;
  const qrPixels = modules * modulePixels;
  const qrSide = qrPixels / dpr;
  const left = Math.floor((canvas.width - qrPixels) / 2) / dpr;
  const top = Math.floor((canvas.height - qrPixels) / 2) / dpr;
  const grid = Array.from({ length: qr.size }, () => Array(qr.size).fill(null));
  for (let row = 0; row < qr.size; row++) {
    for (let column = 0; column < qr.size; column++) {
      if (!qr.getModule(column, row)) continue;
      const x = left + (column + QUIET_ZONE + .5) * moduleSize;
      const y = top + (row + QUIET_ZONE + .5) * moduleSize;
      const finder = (row < 7 && (column < 7 || column >= qr.size - 7))
        || (column < 7 && row >= qr.size - 7);
      const cell = { x, y, finder, neighbors: [] };
      grid[row][column] = cell;
      if (finder) continue;
      for (const neighbor of [grid[row - 1]?.[column], grid[row][column - 1]]) {
        if (!neighbor || neighbor.finder) continue;
        cell.neighbors.push(neighbor);
        neighbor.neighbors.push(cell);
      }
    }
  }

  // Round only exposed corners, keeping shared edges solid between black cells.
  for (const cell of grid.flat()) {
    if (!cell || cell.finder) continue;
    const up = cell.neighbors.some(other => other.y < cell.y);
    const down = cell.neighbors.some(other => other.y > cell.y);
    const left = cell.neighbors.some(other => other.x < cell.x);
    const right = cell.neighbors.some(other => other.x > cell.x);
    cell.corners = [!up && !left, !up && !right, !down && !right, !down && !left];
  }

  const layout = layoutText(source.value, width, height, moduleSize * qr.size);
  drawGlyphs(maskContext, layout, 1);
  const { lines, radius } = traceStrokes(width, height);
  const inset = QUIET_ZONE * moduleSize;
  const aligned = lines.map(points =>
    alignStroke(points, grid, left + inset, top + inset, moduleSize));
  // Whitespace has no ink. Grow the segments from a single central point.
  const inkIndex = spatialIndex(lines.length ? lines.flat() : [{ x: width / 2, y: height / 2 }]);
  const rays = endpointRays(lines);
  for (const ray of rays) traceRay(ray, grid, left + inset, top + inset, moduleSize);
  const near = (QUIET_ZONE + 3.5) * moduleSize;
  const far = qrSide - near;
  const finders = [[near, near], [far, near], [near, far]].map(([x, y]) => {
    const cx = left + x;
    const cy = top + y;
    const frame = findContact(cx, cy, 3 * moduleSize, inkIndex, rays);
    const core = makeCore(cx, cy, moduleSize, radius, inkIndex, rays);
    return { ...frame, core };
  });

  // Reserve the finder and its separator by retracting the actual curves earlier.
  const margin = 5 * moduleSize + Math.max(radius, moduleSize / 2) + 1;
  function nearFinder(point) {
    return finders.some(({ cx, cy }) =>
      Math.abs(point.x - cx) <= margin && Math.abs(point.y - cy) <= margin);
  }
  const curves = aligned.map(({ points, dx, dy }) => {
    const first = points[0];
    const last = points.at(-1);
    const early = points.some(nearFinder);
    const reverse = early && nearFinder(first) !== nearFinder(last)
      ? nearFinder(first) : first.endpoint && !last.endpoint;
    return { points: reverse ? points.slice().reverse() : points, dx, dy, early };
  });
  const paths = makePaths(grid, inkIndex);
  for (const path of paths) {
    path.early = path.seeds.some(seed => {
      const origin = seed.hit?.origin ?? seed.origin;
      return finders.some(({ cx, cy }) =>
        Math.min(origin.x, seed.x) <= cx + margin && Math.max(origin.x, seed.x) >= cx - margin &&
        Math.min(origin.y, seed.y) <= cy + margin && Math.max(origin.y, seed.y) >= cy - margin);
    });
  }
  Object.assign(geometry, { left, top, qrSide, moduleSize, curves, paths, finders, layout, radius });
}

// Fit the turns to the original pen width, allowing adjacent passes to overlap.
function makeCore(cx, cy, step, radius, inkIndex, rays) {
  const size = 3 * step;
  const width = Math.min(2 * radius, size / 2);
  const half = (size - width) / 2;
  const spans = Math.max(2, Math.ceil(size / width) - 1);
  const pitch = 2 * half / spans;
  const contact = findContact(cx, cy, half, inkIndex, rays, 5 * step);
  const { start, direction } = contact;
  const corner = direction > 0 ? Math.ceil(start) : Math.floor(start);
  let point = framePoint(cx, cy, half, corner);
  const path = [contact, point];
  let length = Math.hypot(point.x - contact.x, point.y - contact.y);
  let heading = corner;
  // Three full sides, then shorten the run by one pitch every two turns.
  for (let turn = 0; turn <= 2 * spans; turn++) {
    const count = spans - Math.floor(Math.max(0, turn - 1) / 2);
    const a = framePoint(0, 0, .5, heading);
    heading += direction;
    const b = framePoint(0, 0, .5, heading);
    const run = count * pitch;
    point = { x: point.x + (b.x - a.x) * run, y: point.y + (b.y - a.y) * run };
    length += run;
    path.push(point);
  }
  return { contact, width, path, length, size };
}

function drawCore(core, fraction, radius) {
  const { contact, width, path, length, size } = core;
  const { origin, x, y, distance } = contact;
  const reach = smoothStep((fraction - SLIDE_END) / (.51 - SLIDE_END));
  if (!reach) return;

  const retract = smoothStep((fraction - .51) / .15);
  if (retract < 1) {
    const tipX = origin.x + (x - origin.x) * reach;
    const tipY = origin.y + (y - origin.y) * reach;
    context.beginPath();
    if (distance) {
      context.lineWidth = 2 * radius;
      context.moveTo(origin.x + (x - origin.x) * retract, origin.y + (y - origin.y) * retract);
      context.lineTo(tipX, tipY);
      context.stroke();
    } else if (reach < 1) {
      context.arc(tipX, tipY, radius, 0, Math.PI * 2);
      context.fill();
    }
  }
  if (reach < 1) return;

  // Advance by arc length so short inner turns take less time than outer ones.
  const wind = smoothStep((fraction - .51) / .25);
  const settle = smoothStep((fraction - .72) / (FINDER_READY - .72));
  let remaining = length * wind;
  context.save();
  // Square turns keep adjacent passes tight. Round only the outer silhouette.
  context.beginPath();
  context.roundRect(contact.cx - size / 2, contact.cy - size / 2, size, size, size * .18);
  context.clip();
  context.lineCap = 'square';
  context.lineJoin = 'miter';
  context.lineWidth = 2 * radius + (width - 2 * radius) * settle;
  context.beginPath();
  context.moveTo(x, y);
  for (let i = 1; i < path.length && remaining > 0; i++) {
    const a = path[i - 1];
    const b = path[i];
    const run = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    if (!run) continue;
    const t = Math.min(1, remaining / run);
    context.lineTo(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
    remaining -= run;
  }
  context.stroke();
  context.restore();
}

function drawFinder(finder, fraction, step, radius) {
  const { cx, cy, origin, x, y, start, direction } = finder;
  const reach = smoothStep((fraction - SLIDE_END) / (.53 - SLIDE_END));
  if (!reach) return;
  const outline = smoothStep((fraction - .53) / (FINDER_READY - .53));
  const settle = smoothStep((fraction - .56) / (FINDER_READY - .56));
  drawCore(finder.core, fraction, radius);
  const width = 2 * radius * (1 - settle) + step * settle;
  context.lineWidth = width;
  context.lineJoin = 'round';

  // Both ends stay on the same ray while the stem grows and retracts.
  const retract = finder.distance ? smoothStep((fraction - .53) / .18) : reach;
  if (retract < 1) {
    const dx = x - origin.x;
    const dy = y - origin.y;
    context.beginPath();
    context.moveTo(origin.x + dx * retract, origin.y + dy * retract);
    context.lineTo(origin.x + dx * reach, origin.y + dy * reach);
    context.stroke();
    if (!finder.distance) {
      context.beginPath();
      context.arc(origin.x + dx * reach, origin.y + dy * reach, radius, 0, Math.PI * 2);
      context.fill();
    }
  }
  if (!outline) return;

  // Continue in one direction around the perimeter, turning only at the frame.
  const end = start + direction * 4 * outline;
  const firstCorner = direction > 0 ? Math.floor(start) + 1 : Math.ceil(start) - 1;
  context.beginPath();
  context.moveTo(x, y);
  for (let corner = firstCorner; direction * (end - corner) > 0; corner += direction) {
    const point = framePoint(cx, cy, 3 * step, corner);
    context.lineTo(point.x, point.y);
  }
  if (outline === 1) context.closePath();
  else {
    const tip = framePoint(cx, cy, 3 * step, end);
    context.lineTo(tip.x, tip.y);
  }
  context.stroke();

}

function drawPaths(paths, fraction, step, radius) {
  const ink = new Path2D();
  const tips = new Path2D();
  const settle = smoothStep((fraction - .78) / (SCAN_START - .78));
  const finish = smoothStep((fraction - SCAN_START) / (1 - SCAN_START));
  const baseWidth = 2 * radius * (1 - settle) + step * settle * (.94 + .06 * finish);
  const maxWidth = step + Math.max(0, 2 * radius - step) *
    (1 - smoothStep((fraction - .7) / (FINDER_READY - .7)));
  const width = Math.min(baseWidth, maxWidth);

  for (const { seeds, ordered, depth, early } of paths) {
    // Longer paths start earlier so that short islands don't appear all at once.
    const launch = Math.max(SLIDE_END, Math.min(early ? .46 : .62, .62 - depth * .04));
    const arrival = launch + .17;
    const reach = smoothStep((fraction - launch) / (arrival - launch));
    if (!reach) continue;
    const release = early ? FINDER_READY : .88;
    const retract = smoothStep((fraction - arrival) / (release - arrival));
    const length = depth * smoothStep((fraction - arrival) / (.895 - arrival));

    for (const seed of seeds) {
      const contact = seed.hit ?? seed;
      const origin = contact.origin;
      const x = origin.x + (contact.x - origin.x) * reach;
      const y = origin.y + (contact.y - origin.y) * reach;
      if (seed.hit) {
        ink.moveTo(origin.x + (seed.x - origin.x) * retract,
          origin.y + (seed.y - origin.y) * retract);
        ink.lineTo(x + (seed.x - x) * retract, y + (seed.y - y) * retract);
      }
      seed.tipX = x + (seed.x - x) * retract;
      seed.tipY = y + (seed.y - y) * retract;
    }

    for (const cell of ordered) {
      if (cell.parent) {
        if (length <= cell.depth - 1) break;
        const t = Math.min(1, length - cell.depth + 1);
        const { tipX, tipY } = cell.parent;
        cell.tipX = tipX + (cell.x - tipX) * t;
        cell.tipY = tipY + (cell.y - tipY) * t;
        ink.moveTo(tipX, tipY);
        ink.lineTo(cell.tipX, cell.tipY);
      }
      const side = width * reach;
      const corners = cell.corners.map(exposed =>
        side * (.5 * (1 - settle) + (exposed ? .36 * settle : 0)));
      tips.roundRect(cell.tipX - side / 2, cell.tipY - side / 2, side, side, corners);
    }
  }
  context.lineWidth = width;
  context.stroke(ink);
  context.fill(tips);
}

function paintCurrent() {
  if (!geometry) return;
  const fraction = slider.valueAsNumber / 100;
  const progress = (fraction - GRID_END) / (1 - GRID_END);
  const { width, height, moduleSize, curves, paths, radius } = geometry;
  context.clearRect(0, 0, width + 1, height + 1);
  if (!qr) return;

  if (fraction <= GRID_END) {
    drawGlyphs(context, geometry.layout, fraction / GRID_END);
    return;
  }

  const { left, top, qrSide } = geometry;
  context.fillStyle = '#fff';
  context.fillRect(left, top, qrSide, qrSide);
  const textOpacity = 1 - smoothStep(progress / TEXT_FADE_END);
  if (textOpacity > 0) {
    context.globalAlpha = textOpacity;
    drawGlyphs(context, geometry.layout, 1);
    context.globalAlpha = 1;
  }

  const shade = Math.round(35 * (1 - smoothStep(progress)));
  context.fillStyle = context.strokeStyle = `rgb(${shade}, ${shade}, ${shade})`;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.globalAlpha = 1 - textOpacity;

  // Retract the old strokes along their own curves as the QR paths grow.
  const retract = smoothStep((fraction - .56) / .33);
  // All contacts use the aligned coordinates. Undo the remaining offset until
  // the sliding phase ends, before the first tangent starts extending.
  const slide = smoothStep((fraction - .2) / (SLIDE_END - .2));
  for (const { points, dx, dy, early } of curves) {
    const shrink = early ? smoothStep((fraction - .44) / (FINDER_READY - .44)) : retract;
    if (shrink === 1) continue;
    context.save();
    context.translate(dx * (slide - 1), dy * (slide - 1));
    const length = (points.length - 1) * (1 - shrink);
    context.lineWidth = 2 * radius * (1 - smoothStep((shrink - .55) / .45));
    context.beginPath();
    context.moveTo(points[0].x, points[0].y);
    if (points.length === 1) context.arc(points[0].x, points[0].y, .01, 0, Math.PI * 2);
    for (let i = 1; i <= Math.ceil(length); i++) {
      const a = points[i - 1];
      const b = points[i];
      const t = Math.min(1, length - i + 1);
      context.lineTo(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
    }
    context.stroke();
    context.restore();
  }
  drawPaths(paths, fraction, moduleSize, radius);
  for (const finder of geometry.finders) drawFinder(finder, fraction, moduleSize, radius);
  context.globalAlpha = 1;
}

function render() {
  const amount = Number(slider.value);
  const fraction = amount / 100;
  const progress = (fraction - GRID_END) / (1 - GRID_END);
  const status = amount === 0 ? '文字列' : fraction >= SCAN_START ? 'QRコード' : '変形中';
  progressValue.value = `${amount}%`;
  slider.style.setProperty('--progress', progressValue.value);
  slider.setAttribute('aria-valuetext', `${amount}%（${status}）`);
  canvas.setAttribute('aria-label', `${status}のプレビュー`);
  canvas.setAttribute('aria-hidden', String(!qr));
  empty.hidden = Boolean(qr);
  empty.textContent = source.value ? '変換できる文字列を入力してください。' : '文字列を入力すると、ここに表示されます。';
  excerpt.hidden = !qr || !geometry?.layout?.clipped || progress >= TEXT_FADE_END;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(paintCurrent);
}

function updateSource() {
  const bytes = encoder.encode(source.value);
  const tooLong = bytes.length > MAX_BYTES;
  byteCount.textContent = `${bytes.length} / ${MAX_BYTES} B`;
  inputError.hidden = !tooLong;
  inputError.textContent = tooLong ? `入力を${MAX_BYTES}バイト以内に収めてください。` : '';
  source.setAttribute('aria-invalid', String(tooLong));

  // ECI assignment 26 identifies UTF-8 to QR readers.
  qr = bytes.length && !tooLong
    ? QrCode.encodeSegments([QrSegment.makeEci(26), QrSegment.makeBytes(bytes)], QrCode.Ecc.MEDIUM)
    : null;
  slider.disabled = !qr;
  download.disabled = !qr;
  share.disabled = !qr;
  buildGeometry();
  render();
}

function restoreState() {
  clearTimeout(urlTimer);
  const params = new URLSearchParams(location.search);
  source.value = params.get('text') ?? source.defaultValue;
  const amount = Number(params.get('progress'));
  slider.value = Number.isFinite(amount) ? Math.round(amount) : 0;
  updateSource();
}

function stateUrl(url = new URL(location.href)) {
  url.searchParams.set('text', source.value);
  url.searchParams.set('progress', slider.value);
  return url;
}

// Coalesce rapid slider updates without adding a browser history entry per step.
let urlTimer;
function syncUrl() {
  clearTimeout(urlTimer);
  history.replaceState(history.state, '', stateUrl());
}

function downloadImage() {
  cancelAnimationFrame(frame);
  paintCurrent();
  const image = document.createElement('canvas');
  image.width = canvas.width;
  image.height = canvas.height;
  const output = image.getContext('2d');
  output.fillStyle = '#fff';
  output.fillRect(0, 0, image.width, image.height);
  output.drawImage(canvas, 0, 0);
  const link = document.createElement('a');
  link.download = `srt2qr-${slider.value}.png`;
  link.href = image.toDataURL('image/png');
  link.click();
}

function shareOnX() {
  const intent = new URL('https://x.com/intent/tweet');
  intent.searchParams.set('text', `srt2qrで「${source.value}」をQRコードにしました！ #srt2qr`);
  intent.searchParams.set('url', stateUrl(new URL(location.pathname, location.origin)).href);
  window.open(intent.href, '_blank', 'noopener,noreferrer');
}

source.addEventListener('input', updateSource);
slider.addEventListener('input', render);
for (const control of [source, slider]) {
  control.addEventListener('input', () => {
    clearTimeout(urlTimer);
    urlTimer = setTimeout(syncUrl, 120);
  });
  control.addEventListener('change', syncUrl);
}
window.addEventListener('popstate', restoreState);
download.addEventListener('click', downloadImage);
share.addEventListener('click', shareOnX);

function refreshPreview() {
  buildGeometry();
  render();
}

new ResizeObserver(refreshPreview).observe(stage);
restoreState();
document.fonts.load(previewFont(16)).then(refreshPreview).catch(() => {
  console.warn('丸ゴシックの読み込みに失敗したため、代替フォントを使用します。');
});
