import { QrCode, QrSegment } from './vendor/qrcodegen.js';

const source = document.querySelector('#source');
const slider = document.querySelector('#progress');
const progressValue = document.querySelector('#progress-value');
const byteCount = document.querySelector('#byte-count');
const inputError = document.querySelector('#input-error');
const previewState = document.querySelector('#preview-state');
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
const GRID_END = .4;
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

function strokeExtension(points, index, target, moduleSize) {
  // Estimate the local tangent across several pixels to smooth out raster steps.
  const span = Math.max(2, Math.round(moduleSize * .55));
  const before = points[Math.max(0, index - span)];
  const after = points[Math.min(points.length - 1, index + span)];
  const dx = after.x - before.x;
  const dy = after.y - before.y;
  const length = Math.hypot(dx, dy);
  if (!length) return { x: 0, y: 0 };

  const offsetX = target.x - points[index].x;
  const offsetY = target.y - points[index].y;
  // Continue outward at endpoints. Inside a curve, choose the nearer tangent direction.
  let sign = offsetX * dx + offsetY * dy < 0 ? -1 : 1;
  if (index === 0) sign = -1;
  if (index === points.length - 1) sign = 1;
  const reach = Math.min(moduleSize * 1.6, Math.hypot(offsetX, offsetY));
  return { x: sign * reach * dx / length, y: sign * reach * dy / length };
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

function makeFinder(cx, cy, step, inkIndex, lines) {
  const half = 3 * step;
  let best = null;
  // Only free ends can grow. A fork or the middle of a line is not an endpoint.
  for (const points of lines) {
    for (const index of [0, points.length - 1]) {
      const origin = points[index];
      if (!origin.endpoint) continue;
      const inside = points[index === 0 ? Math.min(5, points.length - 1) : Math.max(0, index - 5)];
      const dx = origin.x - inside.x;
      const dy = origin.y - inside.y;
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
        if (best && distance >= best.distance) continue;
        const direction = dx * (b.x - a.x) + dy * (b.y - a.y) < 0 ? -1 : 1;
        best = { origin, x, y, distance, start: side + u, direction };
      }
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

function matchStrokes(lines, targets, moduleSize, inkIndex) {
  const dotIndex = spatialIndex(targets.slice());

  // Each dot draws from its closest piece of ink. A stroke can supply several dots.
  const sources = new Map();
  for (const target of targets) {
    if (target.finder) continue;
    const point = nearest(inkIndex, target);
    target.distance = Math.hypot(target.x - point.x, target.y - point.y);
    if (!sources.has(point)) sources.set(point, []);
    sources.get(point).push(target);
  }

  return lines.map(points => {
    const parts = [];
    let run;
    for (const [i, point] of points.entries()) {
      // Send surplus ink to the nearest dot, keeping adjacent pieces together.
      const target = nearest(dotIndex, point);
      point.nearest = target;
      const delay = .22 * i / points.length;
      if (run?.target !== target) {
        run = { originIndex: i, target, delay };
        parts.push(run);
      }
      for (const dot of sources.get(point) ?? []) {
        if (dot === target) {
          run.originIndex = i;
        } else {
          parts.push({ originIndex: i, target: dot, delay });
        }
      }
    }
    for (const part of parts) {
      part.extension = strokeExtension(points, part.originIndex, part.target, moduleSize);
    }
    return { points, parts };
  });
}

function smoothStep(value) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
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
  const targets = [];
  for (let row = 0; row < qr.size; row++) {
    for (let column = 0; column < qr.size; column++) {
      if (!qr.getModule(column, row)) continue;
      const x = left + (column + QUIET_ZONE + .5) * moduleSize;
      const y = top + (row + QUIET_ZONE + .5) * moduleSize;
      const finder = (row < 7 && (column < 7 || column >= qr.size - 7))
        || (column < 7 && row >= qr.size - 7);
      targets.push({ x, y, finder });
    }
  }

  const layout = layoutText(source.value, width, height, moduleSize * qr.size);
  drawGlyphs(maskContext, layout, 1);
  const { lines, radius } = traceStrokes(width, height);
  // Whitespace has no ink. Grow the segments from a single central point.
  if (!lines.length) lines.push([{ x: width / 2, y: height / 2 }]);
  const inkIndex = spatialIndex(lines.flat());
  const strokes = matchStrokes(lines, targets, moduleSize, inkIndex);
  const near = (QUIET_ZONE + 3.5) * moduleSize;
  const far = qrSide - near;
  const finders = [[near, near], [far, near], [near, far]].map(([x, y]) =>
    makeFinder(left + x, top + y, moduleSize, inkIndex, lines));
  Object.assign(geometry, { left, top, qrSide, moduleSize, strokes, finders, layout, radius });
}

function drawFinder(finder, fraction, step, lineRadius) {
  const { cx, cy, origin, x, y, start, direction } = finder;
  const reach = smoothStep((fraction - .52) / .12);
  if (!reach) return;
  const outline = smoothStep((fraction - .64) / .22);
  const settle = smoothStep((fraction - .74) / .15);
  const width = 2 * lineRadius * (1 - settle) + step * settle;
  context.lineWidth = width;
  context.lineJoin = 'miter';

  // Both ends stay on the same ray while the stem grows and retracts.
  const retract = finder.distance ? smoothStep((fraction - .64) / .09) : reach;
  if (retract < 1) {
    const dx = x - origin.x;
    const dy = y - origin.y;
    context.beginPath();
    context.moveTo(origin.x + dx * retract, origin.y + dy * retract);
    context.lineTo(origin.x + dx * reach, origin.y + dy * reach);
    context.stroke();
    if (!finder.distance) {
      context.beginPath();
      context.arc(origin.x + dx * reach, origin.y + dy * reach, lineRadius, 0, Math.PI * 2);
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

  const side = 3 * step * smoothStep((fraction - .68) / .2);
  if (side > 0) context.fillRect(cx - side / 2, cy - side / 2, side, side);
}

function paint(fraction, progress) {
  if (!geometry) return;
  const { width, height, moduleSize, strokes, radius } = geometry;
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

  const lines = new Path2D();
  const tips = new Path2D();
  const tension = Math.sin(Math.PI * smoothStep((progress - TEXT_FADE_END) / (1 - TEXT_FADE_END)));
  const bend = .26 * smoothStep((fraction - .64) / .24);
  const pull = bend + (1 - bend) * smoothStep((fraction - .76) / (SCAN_START - .76));
  const lineRadius = radius * (1 - .12 * tension);
  const finish = smoothStep((fraction - SCAN_START) / (1 - SCAN_START));
  const emphasis = smoothStep((fraction - .76) / (SCAN_START - .76)) * (1 - finish);
  for (const { points, parts } of strokes) {
    // Keep the entire centerline connected while its tips move into place.
    for (const point of points) {
      point.bentX = point.x + (point.nearest.x - point.x) * pull;
      point.bentY = point.y + (point.nearest.y - point.y) * pull;
    }
    lines.moveTo(points[0].bentX, points[0].bentY);
    for (const point of points) lines.lineTo(point.bentX, point.bentY);
    for (const { originIndex, extension, target, delay } of parts) {
      if (target.finder) continue;
      const origin = points[originIndex];
      const phase = (progress - delay) / (1 - delay);
      const release = .75 + delay * (SCAN_START - .75);
      const travel = smoothStep((fraction - release) / (SCAN_START - release));
      const stretch = smoothStep(phase / .65) * (1 - travel);
      const baseX = origin.x + (target.x - origin.x) * (bend + (1 - bend) * travel);
      const baseY = origin.y + (target.y - origin.y) * (bend + (1 - bend) * travel);
      const tipX = baseX + extension.x * stretch;
      const tipY = baseY + extension.y * stretch;

      lines.moveTo(baseX, baseY);
      lines.lineTo(tipX, tipY);
      // Short stretches keep more of the original ink. Longer ones narrow
      // and round off, then all tips square up to the full module size.
      const near = target.distance <= Math.max(radius, moduleSize * .48);
      const inset = near ? 0 : .08 * emphasis;
      const side = 2 * lineRadius * (1 - travel) + moduleSize * (1 - inset) * travel;
      const corner = side * ((1 - travel) / 2 + inset * 2 * travel);
      if (corner > 0) tips.roundRect(tipX - side / 2, tipY - side / 2, side, side, corner);
      else tips.rect(tipX - side / 2, tipY - side / 2, side, side);
    }
  }
  if (fraction < SCAN_START) {
    const thin = smoothStep((fraction - .79) / (SCAN_START - .79));
    context.lineWidth = 2 * lineRadius * (1 - thin);
    context.stroke(lines);
  }
  context.fill(tips);
  for (const finder of geometry.finders) drawFinder(finder, fraction, moduleSize, lineRadius);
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
  previewState.hidden = !qr;
  previewState.textContent = status;
  canvas.setAttribute('aria-label', `${status}のプレビュー`);
  canvas.setAttribute('aria-hidden', String(!qr));
  empty.hidden = Boolean(qr);
  empty.textContent = source.value ? '変換できる文字列を入力してください。' : '文字列を入力すると、ここに表示されます。';
  excerpt.hidden = !qr || !geometry?.layout?.clipped || progress >= TEXT_FADE_END;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => paint(fraction, progress));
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
  buildGeometry();
  render();
}

source.addEventListener('input', updateSource);
slider.addEventListener('input', render);
function refreshPreview() {
  buildGeometry();
  render();
}

new ResizeObserver(refreshPreview).observe(stage);
updateSource();
document.fonts.load(previewFont(16)).then(refreshPreview).catch(() => {
  console.warn('丸ゴシックの読み込みに失敗したため、代替フォントを使用します。');
});
