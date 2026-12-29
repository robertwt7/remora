import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The logo, drawn from numbers. The plate on the head of a remora is what it holds on with. Here
 * its ridges are also a barcode, and the teeth of a key.
 */
const INK = '#07171f';
const FOAM = '#e9f3f0';
const LAMP = '#d4ff4f';

// Facing right, on a field of 640 by 260.
const BODY =
  'M618 146 C600 128 574 119 540 117 L394 117 C318 117 236 124 158 137 C122 124 84 98 40 62 ' +
  'C50 100 62 126 78 146 C62 166 50 192 40 230 C84 194 122 168 158 155 ' +
  'C236 180 330 194 420 190 C500 187 566 176 606 160 C612 157 618 152 618 146 Z';
const DORSAL = 'M356 111 C312 82 262 72 208 76 C222 90 226 106 222 121 C262 116 308 112 356 111 Z';
const ANAL =
  'M348 196 C306 222 258 230 206 224 C220 210 224 194 220 179 C258 187 304 193 348 196 Z';
const GILL = 'M474 134 C464 146 464 160 474 173';
const PECTORAL = 'M452 156 C420 152 386 158 356 174 C392 184 428 180 452 156 Z';

/** Where each ridge starts, how wide it is, and how far it stands out. */
const RIDGES = [
  [398, 12, 30],
  [417, 20, 44],
  [444, 9, 36],
  [460, 16, 52],
  [483, 9, 40],
  [499, 24, 52],
  [530, 10, 34],
  [547, 14, 24],
] as const;

const ridges = RIDGES.map(
  ([x, width, height]) =>
    `<rect x="${x}" y="${109 - height}" width="${width}" height="${height}" rx="3"/>`,
).join('');

const fish = (body: string, cut: string, plate: string) =>
  `<g fill="${body}"><path d="${BODY}"/><path d="${DORSAL}"/><path d="${ANAL}"/></g>` +
  `<path d="${PECTORAL}" fill="${cut}"/>` +
  `<path d="${GILL}" fill="none" stroke="${cut}" stroke-width="7" stroke-linecap="round"/>` +
  `<circle cx="548" cy="142" r="8.5" fill="${cut}"/>` +
  `<g fill="${plate}">${ridges}</g>`;

const svg = (box: string, inside: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" role="img" aria-label="Remora">${inside}</svg>\n`;

const icon = (radius: number) =>
  svg(
    '0 0 512 512',
    `<rect width="512" height="512" rx="${radius}" fill="${INK}"/>` +
      `<g transform="translate(256 256) rotate(-45) scale(.86) translate(-329 -146)">${fish(FOAM, INK, LAMP)}</g>`,
  );

/** For browser tabs. Only the head, with fewer and thicker ridges. */
const small = svg(
  '0 0 512 512',
  `<rect width="512" height="512" rx="112" fill="${INK}"/><clipPath id="c"><rect width="512" height="512" rx="112"/></clipPath>` +
    '<g clip-path="url(#c)"><g transform="translate(262 262) rotate(-45) scale(1.85) translate(-478 -132)">' +
    `<path d="M622 150 C600 122 574 112 540 110 L200 110 L200 200 L420 200 C500 198 566 184 610 164 C617 161 622 157 622 150 Z" fill="${FOAM}"/>` +
    `<circle cx="556" cy="144" r="13" fill="${INK}"/><g fill="${LAMP}">` +
    [
      [372, 24, 44],
      [408, 34, 62],
      [454, 22, 50],
      [488, 34, 62],
      [534, 22, 40],
    ]
      .map(([x, w, h]) => `<rect x="${x}" y="${98 - h!}" width="${w}" height="${h}" rx="4"/>`)
      .join('') +
    '</g></g></g>',
);

const files: Record<string, string> = {
  'remora.svg': icon(112),
  'remora-small.svg': small,
  'remora-square.svg': icon(0),
  'remora-on-dark.svg': svg('30 48 600 190', fish(FOAM, INK, LAMP)),
  // The lamp colour is too pale for white paper.
  'remora-on-light.svg': svg('30 48 600 190', fish(INK, '#ffffff', '#5b7d00')),
};
for (const [name, text] of Object.entries(files)) {
  writeFileSync(fileURLToPath(new URL(`../brand/${name}`, import.meta.url)), text);
}
