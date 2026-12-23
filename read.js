// Reading: opens a PDF and finds out where every letter sits on the page.

import { getDocument, GlobalWorkerOptions, OPS, Util } from "./vendor/pdfjs-6.5.438/pdf.min.js";
export { OPS, PasswordResponses } from "./vendor/pdfjs-6.5.438/pdf.min.js";

const PDFJS = new URL("vendor/pdfjs-6.5.438/", import.meta.url).href;
GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.min.js`;

export const openPdf = (data, options) => getDocument({
  ...options,
  data,
  cMapUrl: `${PDFJS}cmaps/`,
  iccUrl: `${PDFJS}iccs/`,
  standardFontDataUrl: `${PDFJS}standard_fonts/`,
  wasmUrl: `${PDFJS}wasm/`,
  disableWorkerRendering: true,
});

const IMAGE_OPS = new Set(Object.keys(OPS).filter((name) => /^paint.*Image/.test(name)).map((name) => OPS[name]));
const EMPTY = [Infinity, Infinity, -Infinity, -Infinity];

// pdf.js only reports the box of a whole run of text, and guessing where a word
// falls inside it can leave the edge of a letter uncovered. So this replays the
// page's drawing operations and records the exact box of each glyph instead.
//
// Boxes are in page points from the top left, four numbers per glyph.
// Spaces have no box. `boxStarts` holds the glyphs that cannot share a bar with the
// one before: those on a new line, and all slanted ones, whose bar would be huge.
export async function readText(page) {
  const { fnArray, argsArray } = await page.getOperatorList();
  const base = page.getViewport({ scale: 1 }).transform;
  const boxes = [], words = [], boxStarts = new Set(), text = [], glyphAt = [];

  const initial = {
    matrix: base, textMatrix: [1, 0, 0, 1, 0, 0], x: 0, y: 0, lineX: 0, lineY: 0,
    font: null, size: 0, charSpacing: 0, wordSpacing: 0, stretch: 1, leading: 0, rise: 0, mode: 0,
  };
  let state = { ...initial };
  const stack = [];
  const save = () => stack.push({ ...state });
  const restore = () => { state = stack.pop() ?? state; };
  const transform = (matrix) => { if (matrix) state.matrix = Util.transform(state.matrix, matrix); };
  const moveText = (x, y) => {
    state.x = state.lineX += x;
    state.y = state.lineY += y;
  };
  const setFont = async ([name, size]) => {
    state.font = await new Promise((resolve) => page.commonObjs.get(name, resolve));
    state.size = size;
  };

  let previous = null; // where the last glyph ended, and in which direction it ran
  let gap = ""; // what separates the next glyph from it: "", " " or "\n"

  const addGlyph = (glyph, matrix, box, advance) => {
    const char = glyph.unicode;
    const [start, end] = [[0, 0], [...advance]];
    for (const point of [start, end]) Util.applyTransform(point, matrix);
    const angle = Math.atan2(end[1] - start[1], end[0] - start[0]);
    const size = (box[3] - box[1]) * Math.hypot(matrix[2], matrix[3]);

    if (previous) {
      const [dx, dy] = [start[0] - previous.end[0], start[1] - previous.end[1]];
      const em = Math.max(size, previous.size);
      const along = (dx * Math.cos(previous.angle) + dy * Math.sin(previous.angle)) / em;
      const across = Math.abs(dy * Math.cos(previous.angle) - dx * Math.sin(previous.angle)) / em;
      const turned = Math.cos(angle - previous.angle) < 0.99;
      if (turned || across > 0.5 || along < -1 || along > 1.5) gap = "\n";
      else if (along > 0.15) gap ||= " ";
    }
    previous = { end, angle, size };
    if (/^\s+$/.test(char)) {
      gap ||= " ";
      return;
    }

    const index = boxes.length / 4;
    const bounds = [...EMPTY];
    Util.axialAlignedBoundingBox(box, matrix, bounds);
    boxes.push(...bounds);

    const slanted = Math.abs(Math.sin(2 * angle)) > 0.02;
    if (gap === "\n" || slanted) boxStarts.add(index);
    if (gap) { text.push(gap); glyphAt.push(index); }
    for (const unit of fold(char).replace(/\s/g, "").split("")) { text.push(unit); glyphAt.push(index); }

    let word = words.at(-1);
    if (!word || gap || word.mode !== state.mode || CJK.test(char) || CJK.test(word.text)) {
      if (word) word.isJoined = !gap; // written without a space before the next one
      word = { text: "", start: index, x: start[0], y: start[1], angle, size, mode: state.mode };
      words.push(word);
    }
    word.text += char.replace(/[\uFB00-\uFB06]/g, (ligature) => ligature.normalize("NFKD"));
    word.end = index + 1;
    word.length = Math.hypot(end[0] - word.x, end[1] - word.y);
    gap = "";
  };

  const showText = (glyphs) => {
    const { font } = state;
    const size = Math.abs(state.size);
    const direction = Math.sign(state.size);
    const unit = size * (font.fontMatrix?.[0] ?? 0.001);
    const origin = Util.transform(Util.transform(state.matrix, state.textMatrix),
      [state.stretch * direction, 0, 0, direction, state.x, state.y + state.rise]);
    const at = (x, y) => Util.transform(origin, [1, 0, 0, 1, x, y]);
    let pen = 0;
    for (const glyph of glyphs) {
      if (typeof glyph === "number") {
        pen += (font.vertical ? 1 : -1) * glyph * size / 1000;
        continue;
      }
      const spacing = (state.charSpacing + (glyph.isSpace ? state.wordSpacing : 0)) * direction;
      if (font.vertical) {
        const [height, originX] = glyph.vmetric;
        const advance = -height * unit - spacing;
        const left = -originX * unit;
        addGlyph(glyph, at(0, -pen), [left, -advance, left + glyph.width * unit, 0], [0, -advance]);
        pen += advance;
      } else {
        const advance = glyph.width * unit + spacing;
        const [left, bottom, right, top] = inkBox(font, glyph.fontChar);
        const box = [Math.min(0, left * size), bottom * size, Math.max(glyph.width * unit, right * size), top * size];
        addGlyph(glyph, at(pen, 0), box, [advance, 0]);
        pen += advance;
      }
    }
    if (font.vertical) state.y -= pen;
    else state.x += pen * state.stretch * direction;
  };

  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i];
    switch (fnArray[i]) {
      case OPS.save: save(); break;
      case OPS.restore: restore(); break;
      case OPS.transform: transform(args); break;
      case OPS.paintFormXObjectBegin: save(); transform(args[0]); break;
      case OPS.paintFormXObjectEnd: restore(); break;
      case OPS.beginGroup: save(); transform(args[0].matrix); break;
      case OPS.endGroup: restore(); break;
      case OPS.beginAnnotation: state = { ...initial }; transform(args[2]); transform(args[3]); break;
      case OPS.beginText: state.textMatrix = initial.textMatrix; state.x = state.y = state.lineX = state.lineY = 0; break;
      case OPS.setTextMatrix: state.textMatrix = args[0]; state.x = state.y = state.lineX = state.lineY = 0; break;
      case OPS.setCharSpacing: state.charSpacing = args[0]; break;
      case OPS.setWordSpacing: state.wordSpacing = args[0]; break;
      case OPS.setHScale: state.stretch = args[0] / 100; break;
      case OPS.setLeading: state.leading = args[0]; break;
      case OPS.setTextRenderingMode: state.mode = args[0]; break;
      case OPS.setTextRise: state.rise = args[0]; break;
      case OPS.setFont: await setFont(args); break;
      case OPS.setGState: for (const [key, value] of args[0]) if (key === "Font") await setFont(value); break;
      case OPS.moveText: moveText(...args); break;
      case OPS.setLeadingMoveText: state.leading = -args[1]; moveText(...args); break;
      case OPS.nextLine: moveText(0, -state.leading); break;
      case OPS.showText: showText(args[0]); break;
    }
  }

  return {
    text: text.join(""), glyphAt, boxes: new Float32Array(boxes), boxStarts, words,
    needsReview: !words.length || fnArray.some((op) => IMAGE_OPS.has(op)),
  };
}

// Reads a page once. If that fails the page can still be shown and exported as an image.
export async function textOf(page) {
  const unreadable = { text: "", words: [], needsReview: true };
  page.reading ??= readText(page.source).catch(() => unreadable);
  page.text = await page.reading;
  page.source.cleanup();
  return page.text;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const inkContext = document.createElement("canvas").getContext("2d");
const inkBoxes = new WeakMap();

// The box a glyph's ink needs, relative to the font size. Never shorter than a
// capital with a descender, so that the shape of a bar says nothing about the word.
function inkBox(font, char) {
  if (!inkBoxes.has(font)) inkBoxes.set(font, new Map());
  const known = inkBoxes.get(font);
  if (!known.has(char)) {
    let left, bottom, right, top;
    if (font.isType3Font) {
      const bounds = [...EMPTY];
      Util.axialAlignedBoundingBox(font.bbox, font.fontMatrix, bounds);
      [left, bottom, right, top] = bounds;
    } else {
      const family = font.systemFontInfo?.css ?? `"${font.loadedName}", ${font.fallbackName}`;
      inkContext.font = `${font.italic ? "italic" : ""} ${font.black ? 900 : font.bold ? 700 : ""} 100px ${family}`;
      const ink = inkContext.measureText(char);
      left = -ink.actualBoundingBoxLeft / 100;
      bottom = -ink.actualBoundingBoxDescent / 100;
      right = ink.actualBoundingBoxRight / 100;
      top = ink.actualBoundingBoxAscent / 100;
    }
    known.set(char, [left, Math.min(bottom, -0.22), right, Math.max(top, 0.8)]);
  }
  return known.get(char);
}

// Letters as they are compared: without case, accents, ligatures or fancy punctuation.
export const fold = (string) => string.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[‘’‛ʼ]/g, "'").replace(/[“”„]/g, '"').replace(/[\u00AD‐-―−]/g, "-");

// Finds `query` in a page read by readText. Returns the boxes of each match.
export function find(query, page) {
  const chars = [...fold(query.trim())];
  if (!chars.length) return [];
  const pattern = (list) => list.map((char) =>
    /\s/.test(char) ? "\\s*" : `\\u{${char.codePointAt(0).toString(16)}}` + (char === "-" ? "\\s*" : "")
  ).join("(?:-\\n)?"); // a word may be hyphenated across two lines
  let source = pattern(chars);
  // PDFs usually store right-to-left text in the order it is drawn, left to right.
  if (/[\u0590-\u08FF]/.test(query)) source += `|${pattern(chars.reverse())}`;
  return Array.from(page.text.matchAll(new RegExp(source, "gu")), ({ index, 0: match }) =>
    barBoxes(page, page.glyphAt[index], page.glyphAt[index + match.length - 1] + 1));
}

// One box per bar for the glyphs from `start` up to `end`.
export function barBoxes({ boxes, boxStarts }, start, end) {
  const bars = [];
  for (let i = start; i < end; i++) {
    if (i === start || boxStarts.has(i)) bars.push([...EMPTY]);
    Util.rectBoundingBox(...boxes.subarray(4 * i, 4 * i + 4), bars.at(-1));
  }
  return bars;
}
