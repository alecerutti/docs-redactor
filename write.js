// Writing: turns pages into images, burns the marks in and builds a new PDF around them.
// Photos stay photos.

import { wordsToKeep } from "./keep.js";
import { openPdf, OPS, readText, textOf } from "./read.js";

const DPI = 200;
const LOWEST_DPI = 72;
const MAX_PIXELS = 16e6; // iOS refuses canvases above 4096 × 4096

// `marks` are { page, boxes, label } with boxes in page points. Calls `onProgress` with
// the number of pages done.
export async function exportPdf(pages, marks, onProgress, signal) {
  const canvas = document.createElement("canvas");
  const results = []; // { width, height, marks, words, jpeg, pixelWidth, pixelHeight }
  for (const [index, page] of pages.entries()) {
    signal.throwIfAborted();
    onProgress(index);
    const pageMarks = marks.filter((mark) => mark.page === index);
    results.push({ width: page.width, height: page.height, marks: pageMarks, ...await rasterise(page, pageMarks, canvas) });
    page.source.cleanup();
  }
  canvas.width = canvas.height = 0; // frees the memory now, which iOS needs
  const pdf = buildPdf(results);
  onProgress(pages.length);
  await verify(pdf, results);
  signal.throwIfAborted();
  return pdf;
}

// A photo is shown as a PDF of one page, to be marked like any other. At the size chosen
// here, a pixel of the photo is a pixel at the full resolution of an export.
export async function photoToPdf(photo) {
  const canvas = await drawPhoto(photo);
  const { width, height } = canvas;
  const jpeg = await encode(canvas, "image/jpeg", 0.95);
  const pdf = buildPdf([{ width: width * 72 / DPI, height: height * 72 / DPI, pixelWidth: width, pixelHeight: height, jpeg, words: [] }]);
  return new Uint8Array(await pdf.arrayBuffer());
}

// Burns the marks into the photo itself. Only its pixels are taken, so the place and time
// it may hold are left behind. PNG stays PNG, anything else becomes JPEG.
export async function exportPhoto(photo, marks, signal) {
  const isPng = (await photo.slice(0, 8).text()).includes("PNG");
  const canvas = await drawPhoto(photo);
  burnMarks(canvas.getContext("2d"), marks, DPI / 72);
  const result = await encode(canvas, isPng ? "image/png" : "image/jpeg", 0.9);

  // Opened again as any viewer would, it must have the same size and be black under the marks.
  const { width, height } = canvas;
  const check = await drawPhoto(result);
  const context = check.getContext("2d");
  const isBlack = (box) => {
    const [left, top, right, bottom] = toPixels(box, DPI / 72);
    const { data } = context.getImageData(left, top, right - left, bottom - top);
    let light = 0;
    for (let i = 0; i < data.length; i += 4) light += Math.max(data[i], data[i + 1], data[i + 2]);
    return light / (data.length / 4) < 32; // on average, as JPEG blurs the edges
  };
  if (check.width !== width || check.height !== height || !marks.every(({ boxes }) => boxes.every(isBlack))) {
    throw new Error("The new file did not pass the check");
  }
  signal.throwIfAborted();
  return result;
}

async function drawPhoto(photo) {
  const bitmap = await createImageBitmap(photo);
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (bitmap.width * bitmap.height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
  canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "#fff"; // behind transparent images
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

async function encode(canvas, type, quality) {
  const image = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  if (!image) throw new Error("The image could not be encoded");
  return image;
}

// Mobile browsers fail in different ways when memory runs out, so any failure
// is retried at a lower resolution before giving up.
async function rasterise(page, marks, canvas) {
  for (let dpi = DPI; ; dpi *= 0.75) {
    try {
      return await burn(page, marks, canvas, dpi);
    } catch (error) {
      if (dpi * 0.75 < LOWEST_DPI) throw error;
    }
  }
}

async function burn(page, marks, canvas, dpi) {
  const scale = Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / (page.width * page.height)));
  canvas.width = Math.max(1, Math.floor(page.width * scale));
  canvas.height = Math.max(1, Math.floor(page.height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const draw = async (operationsFilter) => {
    await page.source.render({ canvas, viewport: page.source.getViewport({ scale }), operationsFilter }).promise;
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    if (image.data[3] !== 255) throw new Error("The page was not drawn"); // iOS can leave a canvas blank
    return image;
  };

  const text = await textOf(page);
  let words = [];
  if (text.words.length) {
    const withoutText = await draw((index, { fnArray }) => fnArray[index] !== OPS.showText);
    words = wordsToKeep(text, marks, withoutText, await draw(), scale);
  } else {
    await draw();
  }

  burnMarks(context, marks, scale);
  context.fillStyle = "#fff";
  context.textAlign = "center";
  context.textBaseline = "middle";
  for (const { boxes, label } of marks) {
    for (const box of label ? boxes : []) {
      context.font = `${labelSize(box, label) * scale}px sans-serif`;
      context.fillText(label, (box[0] + box[2]) / 2 * scale, (box[1] + box[3]) / 2 * scale);
    }
  }
  const jpeg = await encode(canvas, "image/jpeg", 0.85);
  return { words, jpeg, pixelWidth: canvas.width, pixelHeight: canvas.height };
}

const toPixels = ([left, top, right, bottom], scale) =>
  [Math.floor(left * scale), Math.floor(top * scale), Math.ceil(right * scale), Math.ceil(bottom * scale)];

function burnMarks(context, marks, scale) {
  context.fillStyle = "#000";
  for (const box of marks.flatMap(({ boxes }) => boxes)) {
    const [left, top, right, bottom] = toPixels(box, scale);
    context.fillRect(left, top, right - left, bottom - top);
    const [red, green, blue] = context.getImageData((left + right) >> 1, (top + bottom) >> 1, 1, 1).data;
    if (Math.max(red, green, blue) > 8) throw new Error("A mark was not burned in"); // Brave shifts colours a little
  }
}

// The font size, in points, at which a label fits in a box.
export const labelSize = ([left, top, right, bottom], label) =>
  Math.min(0.7 * (bottom - top), 0.9 * (right - left) / (0.7 * label.length));

// Letters that can be written: no spaces, control characters or private codes.
const lettersOf = (word) => word.text.match(/[^\p{C}\s]/gu) ?? [];

// The whole file format needed here: for each page, one JPEG that fills it and the
// words over it as invisible text, the way scanners add the text they recognise.
function buildPdf(pages) {
  const parts = [];
  const offsets = [];
  let length = 0;
  const write = (...chunks) => {
    const part = new Blob(chunks);
    parts.push(part);
    length += part.size;
  };
  const object = (...chunks) => {
    offsets.push(length);
    write(`${offsets.length} 0 obj\n`, ...chunks, "\nendobj\n");
  };
  const stream = (entries, data) => {
    const body = new Blob([data]);
    object(`<< ${entries} /Length ${body.size} >>\nstream\n`, body, "\nendstream");
  };

  // The first font has the ASCII letters under their usual codes, the others borrow
  // the same codes for all the rest.
  const letters = [...new Set([...ASCII, ...pages.flatMap(({ words }) => words.flatMap(lettersOf))])];
  const fonts = Array.from({ length: Math.ceil(letters.length / ASCII.length) },
    (_, i) => letters.slice(i * ASCII.length, (i + 1) * ASCII.length));
  const firstPage = 4 + 2 * fonts.length;

  write("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n"); // the second line marks the file as binary
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${firstPage + 3 * i} 0 R`).join(" ")}] >>`);
  object("<< /Type /FontDescriptor /FontName /LiberationSans /Flags 32 /FontBBox [0 -220 1000 900] " +
    "/ItalicAngle 0 /Ascent 900 /Descent -220 /CapHeight 716 /StemV 80 >>");
  for (const [i, font] of fonts.entries()) {
    // Some readers measure the shapes, so every borrowed code gets the regular shape of an H.
    const encoding = i ? `<< /BaseEncoding /WinAnsiEncoding /Differences [33${" /H".repeat(font.length)}] >>` : "/WinAnsiEncoding";
    stream("", unicodeMap(font));
    object(`<< /Type /Font /Subtype /TrueType /BaseFont /LiberationSans /FontDescriptor 3 0 R /Encoding ${encoding} /FirstChar 32 /LastChar ${32 + font.length} ` +
      `/Widths [${SPACE}${` ${LETTER}`.repeat(font.length)}] /ToUnicode ${offsets.length} 0 R >>`);
  }
  const fontList = fonts.map((_, i) => `/F${i} ${5 + 2 * i} 0 R`).join(" ");
  const places = new Map(letters.map((letter, i) => [letter, { font: Math.floor(i / ASCII.length), code: 33 + i % ASCII.length }]));

  for (const { jpeg, width, height, pixelWidth, pixelHeight, words } of pages) {
    const id = offsets.length + 1;
    object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${id + 1} 0 R ` +
      `/Resources << /XObject << /Page ${id + 2} 0 R >> /Font << ${fontList} >> >> >>`);
    stream("", `q ${width} 0 0 ${height} 0 0 cm /Page Do Q\nBT 3 Tr\n${words.map((word) => showWord(word, height, places)).join("")}ET`);
    stream(`/Type /XObject /Subtype /Image /Width ${pixelWidth} /Height ${pixelHeight} ` +
      "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode", jpeg);
  }
  const xref = length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  write(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${entries}` +
    `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}

const ASCII = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)); // after the space, 32
const SPACE = 250; // widths, in thousandths of the font size
const LETTER = 500;

const hex = (number, digits) => number.toString(16).padStart(digits, "0");

// Tells a reader which letter each code of a font stands for.
function unicodeMap(font) {
  const lines = [" ", ...font].map((letter, code) =>
    `<${hex(32 + code, 2)}> <${letter.split("").map((unit) => hex(unit.charCodeAt(0), 4)).join("")}>`);
  const blocks = []; // of 100 lines at most
  while (lines.length) {
    const block = lines.splice(0, 100);
    blocks.push(`${block.length} beginbfchar\n${block.join("\n")}\nendbfchar\n`);
  }
  return "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Letters def\n/CMapType 2 def\n" +
    `1 begincodespacerange\n<00> <ff>\nendcodespacerange\n${blocks.join("")}endcmap\nend\nend`;
}

// Stretches a word over the place it has in the page image.
function showWord(word, pageHeight, places) {
  const letters = lettersOf(word);
  if (!letters.length) return "";
  const cos = Math.cos(word.angle);
  const sin = Math.sin(word.angle);
  const size = word.size / 1.02; // from the height of a letter box to the size of the font
  const stretch = 100 * Math.max(word.length, 0.1) / (letters.length * size * LETTER / 1000);
  const numbers = (...list) => list.map((number) => number.toFixed(4)).join(" ");
  let output = `${numbers(stretch)} Tz ${numbers(cos, -sin, sin, cos, word.x, pageHeight - word.y)} Tm`;
  let lastFont;
  for (const letter of letters) {
    const { font, code } = places.get(letter);
    if (font !== lastFont) output += `${lastFont === undefined ? "" : "> Tj"} /F${font} ${numbers(size)} Tf <`;
    lastFont = font;
    output += hex(code, 2);
  }
  return `${output}${word.isJoined ? "" : "20"}> Tj\n`;
}

const middleOf = ({ x, y, angle, length, size }) => [
  x + Math.cos(angle) * length / 2 + Math.sin(angle) * size * 0.3,
  y + Math.sin(angle) * length / 2 - Math.cos(angle) * size * 0.3,
];
const isInside = ([x, y], [left, top, right, bottom]) => x > left && x < right && y > top && y < bottom;

// Opens the new file as any reader would. It must hold the words that were kept,
// nothing else, and none of them under a mark.
async function verify(pdf, pages) {
  const task = openPdf(new Uint8Array(await pdf.arrayBuffer()), { maxImageSize: 1 }); // skips the images
  try {
    const result = await task.promise;
    let isClean = result.numPages === pages.length;
    for (let index = 0; isClean && index < pages.length; index++) {
      const { marks, words } = pages[index];
      const standIns = words.filter((word) => word.isStandIn).map((word) => word.text);
      const page = await result.getPage(index + 1);
      const found = await readText(page);
      isClean = !(await page.getAnnotations()).length &&
        found.words.flatMap(lettersOf).join("") === words.flatMap(lettersOf).join("") &&
        !found.words.some((word) => !standIns.includes(word.text) &&
          marks.some(({ boxes }) => boxes.some((box) => isInside(middleOf(word), box))));
      page.cleanup();
    }
    if (!isClean) throw new Error("The new file did not pass the check");
  } finally {
    await task.destroy();
  }
}
