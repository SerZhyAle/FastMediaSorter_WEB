import { qrCode } from '../data/qr-code.js';

// Draws a QR Code SVG (ISO/IEC 18004, byte mode, error-correction M) with a 4-module quiet zone.
// DOM only; colours come from `.{classPrefix}-light` / `.{classPrefix}-dark` in CSS.
export function qrPicture(text, label, classPrefix = 'admin-qr') {
  const qr = qrCode(text);
  if (!qr) return null;
  const quiet = 4;
  const size = qr.size + quiet * 2;
  let path = '';
  qr.modules.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) path += `M${x + quiet} ${y + quiet}h1v1h-1z`;
  }));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', classPrefix);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const back = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  back.setAttribute('class', `${classPrefix}-light`);
  back.setAttribute('width', String(size));
  back.setAttribute('height', String(size));
  const marks = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  marks.setAttribute('class', `${classPrefix}-dark`);
  marks.setAttribute('d', path);
  svg.append(back, marks);
  return svg;
}
