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
const DOT_RADIUS = .55;
const FINDER_DOT_RADIUS = .64;
const TEXT_COLOR = '#232522';
const encoder = new TextEncoder();
const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('ja', { granularity: 'grapheme' })
  : null;

let qr = null;
let geometry;
let frame;

function wrapText(paragraphs, maxWidth) {
  const lines = [];
  for (const paragraph of paragraphs) {
    let line = '';
    for (const character of paragraph) {
      if (line && maskContext.measureText(line + character).width > maxWidth) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
    lines.push(line);
  }
  return lines;
}

function makeTextMask(value, width, height) {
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
    maskContext.font = `700 ${size}px -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic", sans-serif`;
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
    lines[maxLines - 1] = '…';
  }

  maskContext.fillStyle = TEXT_COLOR;
  maskContext.textAlign = 'center';
  maskContext.textBaseline = 'middle';
  for (const [index, line] of lines.entries()) {
    const y = height / 2 + (index - (lines.length - 1) / 2) * lineHeight;
    maskContext.fillText(line, width / 2, y);
  }
  return clipped;
}

// Morton order keeps nearby points together as they are matched to QR modules.
function spatialOrder(x, y, width, height) {
  const column = Math.floor(x / width * 1023);
  const row = Math.floor(y / height * 1023);
  let key = 0;
  for (let bit = 0; bit < 10; bit++) {
    key |= ((column >> bit) & 1) << (2 * bit);
    key |= ((row >> bit) & 1) << (2 * bit + 1);
  }
  return key;
}

function makeTextPoints(width, height, targetCount) {
  const pixels = maskContext.getImageData(0, 0, width, height).data;
  let opaquePixels = 0;
  for (let alpha = 3; alpha < pixels.length; alpha += 4) {
    if (pixels[alpha] > 100) opaquePixels++;
  }
  const spacing = Math.max(1, Math.min(6, Math.sqrt(opaquePixels / targetCount)));
  const points = [];
  for (let y = spacing / 2; y < height; y += spacing) {
    for (let x = spacing / 2; x < width; x += spacing) {
      const alpha = (Math.floor(y) * width + Math.floor(x)) * 4 + 3;
      if (pixels[alpha] > 100) {
        points.push({ x, y, order: spatialOrder(x, y, width, height) });
      }
    }
  }
  points.sort((a, b) => a.order - b.order);
  return { points, size: spacing * .9 };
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
      // Dots that move into a finder pattern fade into its continuous ring.
      const inFinder = (row < 7 && (column < 7 || column >= qr.size - 7))
        || (column < 7 && row >= qr.size - 7);
      const radius = moduleSize * (inFinder ? FINDER_DOT_RADIUS : DOT_RADIUS);
      targets.push({ x, y, radius, inFinder, order: spatialOrder(x, y, width, height) });
    }
  }
  targets.sort((a, b) => a.order - b.order);

  const clipped = makeTextMask(source.value, width, height);
  const text = makeTextPoints(width, height, targets.length);
  const particleCount = Math.max(text.points.length, targets.length);
  const particles = Array.from({ length: particleCount }, (_, index) => {
    const from = text.points[Math.floor(index * text.points.length / particleCount)];
    const to = targets[Math.floor(index * targets.length / particleCount)];
    return { from: from ?? to, to };
  });
  Object.assign(geometry, { left, top, qrSide, moduleSize, targets, particles, clipped, text });
}

function paintFinders() {
  const { left, top, moduleSize } = geometry;
  const near = QUIET_ZONE;
  const far = QUIET_ZONE + qr.size - 7;
  const cornerRadius = .65 * moduleSize;
  for (const [column, row] of [[near, near], [far, near], [near, far]]) {
    const x = left + column * moduleSize;
    const y = top + row * moduleSize;
    const finder = new Path2D();
    for (const inset of [0, 1, 2]) {
      const offset = inset * moduleSize;
      const side = (7 - 2 * inset) * moduleSize;
      finder.roundRect(x + offset, y + offset, side, side, cornerRadius);
    }
    context.fill(finder, 'evenodd');
  }
}

function paint(progress) {
  if (!geometry) return;
  const { width, height, left, top, qrSide, targets, particles, text } = geometry;
  context.clearRect(0, 0, width + 1, height + 1);
  if (!qr) return;

  if (progress === 1) {
    context.fillStyle = '#fff';
    context.fillRect(left, top, qrSide, qrSide);
    context.fillStyle = '#000';
    context.beginPath();
    for (const { x, y, radius, inFinder } of targets) {
      if (inFinder) continue;
      context.moveTo(x + radius, y);
      context.arc(x, y, radius, 0, Math.PI * 2);
    }
    context.fill();
    paintFinders();
    return;
  }

  const textOpacity = Math.max(0, 1 - progress / .15);
  if (textOpacity > 0) {
    context.globalAlpha = textOpacity;
    context.drawImage(mask, 0, 0);
    context.globalAlpha = 1;
  }
  if (progress === 0) return;

  const whiteOpacity = Math.max(0, (progress - .72) / .28);
  if (whiteOpacity > 0) {
    context.globalAlpha = whiteOpacity;
    context.fillStyle = '#fff';
    context.fillRect(left, top, qrSide, qrSide);
  }

  const t = progress * progress * (3 - 2 * progress);
  const startRadius = text.size / 2;
  const shade = Math.round(35 * (1 - t));
  const dotOpacity = text.points.length > 0 ? 1 - textOpacity : progress;
  const finderOpacity = Math.max(0, (progress - .88) / .12);
  context.fillStyle = `rgb(${shade}, ${shade}, ${shade})`;
  context.globalAlpha = dotOpacity;
  const dots = new Path2D();
  const finderDots = new Path2D();
  for (const { from, to } of particles) {
    const x = from.x + (to.x - from.x) * t;
    const y = from.y + (to.y - from.y) * t;
    const radius = startRadius + (to.radius - startRadius) * t;
    const path = to.inFinder ? finderDots : dots;
    path.moveTo(x + radius, y);
    path.arc(x, y, radius, 0, Math.PI * 2);
  }
  context.fill(dots);
  context.globalAlpha = dotOpacity * (1 - finderOpacity);
  context.fill(finderDots);
  if (finderOpacity > 0) {
    context.globalAlpha = finderOpacity;
    paintFinders();
  }
  context.globalAlpha = 1;
}

function render() {
  const amount = Number(slider.value);
  const status = amount === 0 ? '文字列' : amount === 100 ? 'QRコード' : '変形中';
  progressValue.value = `${amount}%`;
  slider.style.setProperty('--progress', progressValue.value);
  slider.setAttribute('aria-valuetext', `${amount}%（${status}）`);
  previewState.hidden = !qr;
  previewState.textContent = status;
  canvas.setAttribute('aria-label', `${status}のプレビュー`);
  canvas.setAttribute('aria-hidden', String(!qr));
  empty.hidden = Boolean(qr);
  empty.textContent = source.value ? '変換できる文字列を入力してください。' : '文字列を入力すると、ここに表示されます。';
  excerpt.hidden = !qr || !geometry?.clipped || amount >= 15;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => paint(amount / 100));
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
new ResizeObserver(() => {
  buildGeometry();
  render();
}).observe(stage);
updateSource();
