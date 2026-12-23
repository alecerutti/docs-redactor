// The interface: shows the pages, collects the marks and hands both to the exporter.

import { barBoxes, find, fold, openPdf, PasswordResponses, textOf } from "./read.js";
import { exportPdf, exportPhoto, labelSize, photoToPdf } from "./write.js";

const $ = (id) => document.getElementById(id);
const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const isTouch = matchMedia("(pointer: coarse)").matches;
const MAX_SCREEN_PIXELS = 6e6; // per page, to stay within the memory of a phone

let pdf = null;
let photo = null; // the content of the file, if it is a photo and not a PDF
let pages = []; // { source, width, height, element }, later also text, drawing and isLeftOut
let marks = []; // { page, boxes, term, isFree }, with the term if it was found by one; replaced and never modified, so that undo can keep the old ones
let past = [];
let matches = []; // same shape as marks
let pending = []; // the matches not covered by a mark yet
let current = 0; // index in pending
let chosen = null; // the mark that was tapped, waiting for Remove mark

function say(message) {
  $("status").textContent = message;
}
addEventListener("pointerdown", () => say(""));

// ---- Open

let opening = 0;

async function openFile(file) {
  if (!file || document.querySelector("dialog[open]")) return;
  const turn = ++opening;
  say("Opening…");
  let task;
  try {
    // Told from the content, as the type of a file can be missing.
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isPdf = new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-");
    const nextPhoto = isPdf ? null : new Blob([bytes]);
    task = openPdf(isPdf ? bytes : await photoToPdf(nextPhoto));
    task.onPassword = async (answer, reason) => answer(await askPassword(reason));
    const nextPdf = await task.promise;
    const nextPages = [];
    const nextMarks = [];
    for (let index = 0; index < nextPdf.numPages; index++) {
      const page = await nextPdf.getPage(index + 1);
      const viewport = page.getViewport({ scale: 1 });
      const { width, height } = viewport;
      nextPages.push({ source: page, width, height, element: pageElement(index, width, height) });
      for (const boxes of await highlights(page, viewport)) nextMarks.push(makeMark(index, boxes, viewport));
    }
    if (turn !== opening) return task.destroy();
    pdf?.loadingTask.destroy();
    [pdf, photo, pages, marks, past] = [nextPdf, nextPhoto, nextPages, nextMarks, []];
    showPages();
    say(marks.length ? `${plural(marks.length, "highlight")} found and marked. Review before exporting.` : "");
  } catch (error) {
    task?.destroy();
    if (turn !== opening) return;
    say(error.name === "PasswordException" ? "" : "This file could not be opened. It may be damaged, or not a PDF or a photo.");
  }
}

function askPassword(reason) {
  const dialog = $("password");
  const wasWrong = reason === PasswordResponses.INCORRECT_PASSWORD;
  $("password-error").textContent = wasWrong ? "That password is not correct." : "";
  $("password-input").value = "";
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.onclose = () => {
      resolve(dialog.returnValue ? $("password-input").value : new Error("Cancelled"));
      $("password-input").value = "";
    };
  });
}

$("password-cancel").onclick = () => $("password").close();

async function highlights(page, viewport) {
  const annotations = await page.getAnnotations();
  return annotations.filter(({ subtype }) => subtype === "Highlight" || subtype === "Underline")
    .map(({ quadPoints, rect }) => {
      // One quad per line of text, each with four corners: the first and last are opposite.
      // For a single line `rect` is better, as it includes the rounded ends.
      const quads = quadPoints?.length > 8 ? Array.from({ length: quadPoints.length / 8 },
        (_, i) => [quadPoints[8 * i], quadPoints[8 * i + 1], quadPoints[8 * i + 6], quadPoints[8 * i + 7]]) : [rect];
      return quads.map(([x0, y0, x1, y1]) =>
        cornersToBox(...viewport.convertToViewportPoint(x0, y0), ...viewport.convertToViewportPoint(x1, y1)));
    });
}

const cornersToBox = (x0, y0, x1, y1) => [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];

$("open").onclick = () => $("file").click();
$("file").onchange = ({ target }) => {
  openFile(target.files[0]);
  target.value = "";
};
addEventListener("dragover", (event) => {
  event.preventDefault();
  document.body.classList.add("dropping");
});
addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) document.body.classList.remove("dropping");
});
addEventListener("drop", (event) => {
  event.preventDefault();
  document.body.classList.remove("dropping");
  openFile(event.dataTransfer.files[0]);
});
addEventListener("beforeunload", (event) => {
  if (marks.length) event.preventDefault();
});

// ---- Pages

const nearby = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    const page = pages.find(({ element }) => element === target);
    if (!page) continue;
    page.isNear = isIntersecting;
    drawPage(page);
  }
}, { rootMargin: "100% 0px" });

function pageElement(index, width, height) {
  const element = document.createElement("div");
  element.className = "page";
  element.role = "group";
  element.ariaLabel = `Page ${index + 1}`;
  element.style.aspectRatio = `${width} / ${height}`;
  return element;
}

function showPages() {
  document.body.classList.remove("empty");
  nearby.disconnect();
  $("pages").replaceChildren(...pages.map(({ element }) => element));
  for (const { element } of pages) nearby.observe(element);
  scrollTo(0, 0);
  search();
}

async function drawPage(page) {
  const old = page.element.querySelector("canvas");
  if (!page.isNear) {
    page.drawing?.cancel();
    old?.remove();
    return;
  }
  const zoom = devicePixelRatio * visualViewport.scale;
  const scale = Math.min(page.element.clientWidth * zoom / page.width, Math.sqrt(MAX_SCREEN_PIXELS / (page.width * page.height)));
  const width = Math.floor(page.width * scale);
  if (old?.width === width) return;

  page.drawing?.cancel();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = Math.floor(page.height * scale);
  page.drawing = page.source.render({ canvas, viewport: page.source.getViewport({ scale }) });
  try {
    await page.drawing.promise;
    old?.remove();
    page.element.prepend(canvas);
    addWords(page, await textOf(page));
  } catch (error) {
    if (error.name !== "RenderingCancelledException") say(`${page.element.ariaLabel} could not be shown.`);
  }
}

let resizing;
visualViewport.addEventListener("resize", () => {
  clearTimeout(resizing);
  resizing = setTimeout(() => pages.filter((page) => page.isNear).forEach(drawPage), 200);
});

// Zooming in with two fingers leaves everything fixed outside the view. While it lasts,
// style.css uses these to keep the tools and the dialogs in sight, at their usual size.
function followZoom() {
  const { scale, offsetLeft, offsetTop, height } = visualViewport;
  const { classList, style } = document.documentElement;
  classList.toggle("zoomed", scale > 1.01);
  style.setProperty("--view-left", `${offsetLeft}px`);
  style.setProperty("--view-bottom", `${offsetTop + height}px`);
  style.setProperty("--view-scale", 1 / scale);
}
visualViewport.addEventListener("resize", followZoom);
visualViewport.addEventListener("scroll", followZoom);

// Transparent words over the page image, to be selected.
function addWords(page, { words }) {
  if (page.element.querySelector(".words")) return;
  const layer = document.createElement("div");
  layer.className = "words";
  const ruler = document.createElement("canvas").getContext("2d");
  ruler.font = "100px sans-serif";
  for (const word of words) {
    const span = document.createElement("span");
    word.node = document.createTextNode(`${word.text} `);
    span.append(word.node);
    const { x, y, angle, size, length } = word;
    const naturalLength = ruler.measureText(word.text).width * size / 100;
    span.style.left = `${100 * (x + 0.8 * size * Math.sin(angle)) / page.width}%`;
    span.style.top = `${100 * (y - 0.8 * size * Math.cos(angle)) / page.height}%`;
    span.style.fontSize = `${100 * size / page.width}cqw`;
    span.style.transform = `rotate(${angle}rad) scaleX(${length / naturalLength || 1})`;
    layer.append(span);
  }
  page.element.querySelector("canvas").after(layer);
}

// ---- Mark

// Marks are slightly larger than what they cover, so that no letter edge survives.
function makeMark(page, boxes, { width, height }) {
  const padding = 0.75;
  return {
    page,
    boxes: boxes.map(([left, top, right, bottom]) => [
      Math.max(0, left - padding), Math.max(0, top - padding),
      Math.min(width, right + padding), Math.min(height, bottom + padding),
    ]),
  };
}

function setMarks(next) {
  past.push(marks);
  marks = next;
  choose(null);
}

function undo() {
  marks = past.pop() ?? marks;
  choose(null);
}

function choose(mark) {
  chosen = mark;
  $("remove-mark").hidden = !mark;
  paint();
}

function paint() {
  for (const element of document.querySelectorAll(".mark, .match")) element.remove();
  const marked = new Set(marks); // a match becomes a mark as it is
  pending = matches.filter((match) => !marked.has(match) && !isCovered(match));
  current = Math.max(0, Math.min(current, pending.length - 1));

  const labels = labelMarks();
  for (const mark of marks) {
    const label = labels.get(mark);
    for (const box of mark.isFree ? [boundsOf(mark.boxes)] : mark.boxes) {
      const button = document.createElement("button");
      button.className = mark === chosen ? "mark chosen" : "mark";
      button.title = "Click to remove";
      button.ariaLabel = `Remove mark ${label ? `${label} ` : ""}on page ${mark.page + 1}`;
      if (label) {
        button.dataset.label = label;
        button.style.fontSize = `${100 * labelSize(box, label) / pages[mark.page].width}cqw`;
      }
      button.onclick = () => {
        if (hasDrawn) return;
        if (lastInput === "touch") {
          // A finger can land on a mark by accident, so a button asks first.
          getSelection().removeAllRanges();
          return choose(mark === chosen ? null : mark);
        }
        removeMark(mark);
        $("undo").focus({ preventScroll: true });
      };
      place(button, box, pages[mark.page]);
      if (mark.isFree) cutOut(button, mark.boxes);
    }
  }
  for (const match of pending) {
    for (const box of match.boxes) {
      const outline = document.createElement("div");
      outline.className = match === pending[current] ? "match current" : "match";
      place(outline, box, pages[match.page]);
    }
  }

  $("undo").disabled = !past.length;
  $("export").disabled = !marks.length && pages.length < 2;
  $("count").value = pending.length ? `${current + 1} of ${pending.length}`
    : matches.length ? "All marked" : $("query").value.trim() ? "No matches" : "";
  for (const id of ["previous", "next", "redact", "redact-all"]) $(id).disabled = !pending.length;
}

function place(element, [left, top, right, bottom], { width, height, element: parent }) {
  element.style.left = `${100 * left / width}%`;
  element.style.top = `${100 * top / height}%`;
  element.style.width = `${100 * (right - left) / width}%`;
  element.style.height = `${100 * (bottom - top) / height}%`;
  parent.append(element);
}

const boundsOf = (boxes) => [
  boxes.reduce((least, box) => Math.min(least, box[0]), Infinity), boxes.reduce((least, box) => Math.min(least, box[1]), Infinity),
  boxes.reduce((most, box) => Math.max(most, box[2]), -Infinity), boxes.reduce((most, box) => Math.max(most, box[3]), -Infinity),
];

// Gives an element placed over all the boxes of a line drawn by hand their exact shape,
// for the eye and for clicks. The outline goes around each box and then back along the
// same way, so that the passages between boxes enclose nothing.
function cutOut(element, boxes) {
  const [left, top, right, bottom] = boundsOf(boxes);
  const at = (x, y) => `${(100 * (x - left) / (right - left)).toFixed(2)}% ${(100 * (y - top) / (bottom - top)).toFixed(2)}%`;
  const around = boxes.flatMap(([x0, y0, x1, y1]) => [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1), at(x0, y0)]);
  const back = boxes.map(([x0, y0]) => at(x0, y0)).reverse();
  element.classList.add("free");
  element.style.clipPath = `polygon(nonzero, ${[...around, ...back].join(", ")})`;
}

// Whether other marks hide all of a mark or match.
const isCovered = (item) => item.boxes.every((inner) =>
  marks.some((mark) => mark !== item && mark.page === item.page && mark.boxes.some((outer) =>
    outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3])));

// Every term gets a letter, the same throughout the document, so that a reader can tell
// one from another: [A], [B]… [Z], [AA]. A mark inside a larger one needs none.
function labelMarks() {
  const labels = new Map(); // by mark
  const letters = new Map(); // by term
  for (const mark of marks) {
    if (!mark.term || isCovered(mark)) continue;
    if (!letters.has(mark.term)) letters.set(mark.term, `[${letterFor(letters.size)}]`);
    labels.set(mark, letters.get(mark.term));
  }
  return labels;
}

const letterFor = (index) =>
  (index < 26 ? "" : letterFor(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + index % 26);

const removeMark = (mark) => setMarks(marks.filter((other) => other !== mark));

$("undo").onclick = undo;
$("remove-mark").onclick = () => removeMark(chosen);
$("pages").addEventListener("click", ({ target }) => {
  if (chosen && !target.closest(".mark")) choose(null);
});
$("preview").onclick = ({ target }) => {
  target.ariaPressed = $("pages").classList.toggle("preview");
};

// ---- Mark text: a selection, always of whole words

function selectedMarks() {
  const selection = getSelection();
  if (selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  return pages.flatMap((page, index) => {
    if (!range.intersectsNode(page.element)) return [];
    const words = page.text?.words.filter(({ node, text }) => node && range.intersectsNode(node) &&
      !(range.startContainer === node && range.startOffset >= text.length) &&
      !(range.endContainer === node && range.endOffset === 0)) ?? [];
    return words.length ? [makeMark(index, barBoxes(page.text, words[0].start, words.at(-1).end), page)] : [];
  });
}

function redactSelection(event) {
  event.preventDefault();
  const selected = selectedMarks();
  if (selected.length) setMarks([...marks, ...selected]);
  getSelection().removeAllRanges();
}

// Browsers select half the page when a drag passes over blank space, so the mouse
// is followed here, from word to word. Releasing it redacts the selection.
let lastInput = ""; // "mouse", "touch", "pen" or "keyboard"
let anchor = null; // the word where the drag began

addEventListener("pointerdown", (event) => { lastInput = event.pointerType; }, true);
addEventListener("keydown", () => { lastInput = "keyboard"; }, true);

$("pages").addEventListener("mousedown", (event) => {
  if (lastInput !== "mouse" || event.button || !$("text-mode").checked || event.target.closest(".mark")) return;
  event.preventDefault();
  $("query").blur();
  anchor = wordNear(event);
  if (event.detail === 2) selectWords(anchor, anchor);
});
addEventListener("mousemove", (event) => {
  const word = anchor && wordNear(event);
  if (word) selectWords(anchor, word);
});
addEventListener("mouseup", (event) => {
  if (anchor) redactSelection(event);
  anchor = null;
});

// The closest word on the closest line, so that margins behave like the text beside them.
function wordNear(event) {
  const page = pages.find(({ element }) => element.contains(event.target));
  if (!page?.text) return null;
  const [x, y] = pagePoint(event, page);
  let nearest = null;
  let shortest = Infinity;
  for (const word of page.text.words) {
    const [left, top, right, bottom] = barBoxes(page.text, word.start, word.end)[0];
    const dx = Math.max(left - x, 0, x - right);
    const dy = Math.max(top - y, 0, y - bottom);
    const distance = Math.abs(Math.cos(word.angle)) > 0.7 ? 1000 * dy + dx : 1000 * dx + dy;
    if (distance < shortest) [nearest, shortest] = [word, distance];
  }
  return nearest;
}

function selectWords(from, to) {
  if (!from) return;
  const isBackward = from.node.compareDocumentPosition(to.node) & Node.DOCUMENT_POSITION_PRECEDING;
  const [start, end] = isBackward ? [to, from] : [from, to];
  getSelection().setBaseAndExtent(start.node, 0, end.node, end.text.length);
}

// With touch or keyboard the browser selects, and a button does the rest.
document.addEventListener("selectionchange", () => {
  const canRedact = lastInput !== "mouse" && selectedMarks().length > 0;
  $("redact-selection").hidden = !canRedact;
  if (canRedact && chosen) choose(null);
});
$("redact-selection").onclick = redactSelection;
$("redact-selection").ontouchend = redactSelection; // iOS drops the selection before the click

// ---- Mark an area, as a box or freehand: one finger or the mouse draws, two fingers scroll and zoom

const pointers = new Map();
let drawing = null; // { index, element, start, boxes, isFree }
let hasDrawn = false; // tells the click that ends a drag from a real one

const pagePoint = ({ clientX, clientY }, { element, width, height }) => {
  const frame = element.getBoundingClientRect();
  return [
    Math.max(0, Math.min(1, (clientX - frame.left) / frame.width)) * width,
    Math.max(0, Math.min(1, (clientY - frame.top) / frame.height)) * height,
  ];
};

$("pages").addEventListener("pointerdown", (event) => {
  hasDrawn = false;
  if ($("text-mode").checked || event.button) return;
  if (event.isPrimary) pointers.clear(); // the first finger: any other left here was lost by the browser
  pointers.set(event.pointerId, event);
  drawing?.element.remove();
  drawing = null;
  const index = pages.findIndex(({ element }) => element.contains(event.target));
  if (pointers.size > 1 || index < 0) return;
  const element = document.createElement("div");
  element.className = "draft";
  drawing = { index, element, start: pagePoint(event, pages[index]), boxes: [], isFree: $("free-mode").checked };
});

addEventListener("pointermove", (event) => {
  const last = pointers.get(event.pointerId);
  if (!last) return;
  pointers.set(event.pointerId, event);
  if (pointers.size > 1) {
    scrollBy((last.clientX - event.clientX) / pointers.size, (last.clientY - event.clientY) / pointers.size);
  } else if (drawing) {
    const page = pages[drawing.index];
    if (drawing.isFree) drawTo(pagePoint(event, page), page);
    else drawing.boxes = [cornersToBox(...drawing.start, ...pagePoint(event, page))];
    if (!drawing.boxes.length) return;
    place(drawing.element, boundsOf(drawing.boxes), page);
    if (drawing.isFree) cutOut(drawing.element, drawing.boxes);
  }
});

// A line drawn by hand is a trail of small overlapping squares, about as tall as a line
// of text. Being boxes, they are burned in and checked like any other mark.
function drawTo([x, y], { width, height }) {
  const half = Math.min(width, height) / 100;
  const step = half / 6;
  const [fromX, fromY] = drawing.start;
  const distance = Math.hypot(x - fromX, y - fromY);
  for (let done = step; done <= distance; done += step) {
    const [atX, atY] = drawing.start = [fromX + (x - fromX) * done / distance, fromY + (y - fromY) * done / distance];
    drawing.boxes.push([atX - half, atY - half, atX + half, atY + half]);
  }
}

// touch-action in style.css should be enough, but a browser that scrolls anyway would
// cancel the drawing.
$("pages").addEventListener("touchmove", (event) => {
  if (drawing) event.preventDefault();
}, { passive: false });

function endDrawing(event) {
  if (!pointers.delete(event.pointerId) || !drawing) return;
  const { index, element, boxes, isFree } = drawing;
  drawing = null;
  element.remove();
  const [left, top, right, bottom] = boundsOf(boxes);
  const isTooSmall = isFree ? boxes.length < 3 : !(right - left >= 3 && bottom - top >= 3); // a click that slipped
  if (event.type === "pointercancel" || isTooSmall) return;
  hasDrawn = true;
  setMarks([...marks, { ...makeMark(index, boxes, pages[index]), isFree }]);
}
addEventListener("pointerup", endDrawing);
addEventListener("pointercancel", endDrawing);

// ---- Find

let searching = 0;

async function search() {
  const turn = ++searching;
  const query = $("query").value;
  const found = [];
  const unsure = [];
  matches = [];
  $("warning").textContent = "";
  paint();
  if (!query.trim() || $("find").hidden) return;
  for (const [index, page] of pages.entries()) {
    if (!page.text) $("count").value = "Searching…";
    const text = await textOf(page);
    if (turn !== searching) return;
    for (const boxes of find(query, text)) found.push({ ...makeMark(index, boxes, page), term: fold(query.trim()) });
    if (text.needsReview) unsure.push(index + 1);
  }
  matches = found;
  current = 0;
  if (unsure.length) {
    $("warning").textContent = `Matches may be missed where there are images or no text. Check page${unsure.length > 1 ? "s" : ""} ${ranges(unsure)} by eye.`;
  }
  goTo(0);
}

// [1, 2, 3, 7] becomes "1–3, 7"
const ranges = (numbers) => numbers.filter((n) => !numbers.includes(n - 1)).map((first) => {
  let last = first;
  while (numbers.includes(last + 1)) last++;
  return first === last ? first : `${first}–${last}`;
}).join(", ");

function goTo(index) {
  current = (index + pending.length) % pending.length || 0;
  paint();
  document.querySelector(".match.current")?.scrollIntoView({ block: "center" });
}

function toggleFind(isOpen) {
  $("find").hidden = !isOpen;
  $("open-find").ariaExpanded = isOpen;
  if (isOpen) $("query").select();
  else $("open-find").focus();
  search();
}

let typing;
$("query").oninput = () => {
  clearTimeout(typing);
  typing = setTimeout(search, 150);
};
$("find").onsubmit = (event) => {
  event.preventDefault();
  if (isTouch) $("query").blur(); // puts the keyboard away
  goTo(current + 1);
};
$("open-find").onclick = () => toggleFind($("find").hidden);
$("close-find").onclick = () => toggleFind(false);
$("previous").onclick = () => goTo(current - 1);
$("next").onclick = () => goTo(current + 1);
$("redact").onclick = () => {
  setMarks([...marks, pending[current]]);
  goTo(current);
};
$("redact-all").onclick = () => setMarks([...marks, ...pending]);

addEventListener("keydown", (event) => {
  if (!pages.length || document.querySelector("dialog[open]")) return;
  const isCommand = event.ctrlKey || event.metaKey;
  if (isCommand && event.key === "f") {
    // The browser's own search would only see the pages near the viewport.
    event.preventDefault();
    toggleFind(true);
  } else if (isCommand && event.key === "z" && event.target !== $("query")) {
    event.preventDefault();
    undo();
  } else if (event.key === "Escape" && !$("find").hidden) {
    toggleFind(false);
  }
});

// ---- Choose the pages to export

// Sheets are drawn only when scrolled into view, as a document can have hundreds.
const sheetsInView = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    sheetsInView.unobserve(target);
    drawSheet(target, Number(target.dataset.index));
  }
}, { root: $("sheets") });

function choosePages() {
  $("sheets").replaceChildren(...pages.map((page, index) => {
    const label = document.createElement("label");
    const canvas = document.createElement("canvas");
    const box = document.createElement("input");
    canvas.style.aspectRatio = `${page.width} / ${page.height}`;
    canvas.dataset.index = index;
    box.type = "checkbox";
    box.checked = !page.isLeftOut;
    box.ariaLabel = `Page ${index + 1}`;
    label.append(canvas, box, index + 1);
    sheetsInView.observe(canvas);
    return label;
  }));
  countSheets();
  $("page-choice").returnValue = "";
  $("page-choice").showModal();
}

// A small picture of the page as it will come out, with its marks in black.
async function drawSheet(canvas, index) {
  const { source, width, height } = pages[index];
  const scale = canvas.clientWidth * devicePixelRatio / width;
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  try {
    await source.render({ canvas, viewport: source.getViewport({ scale }) }).promise;
  } catch {
    return; // stays blank, and can be chosen by its number
  }
  const context = canvas.getContext("2d");
  for (const [left, top, right, bottom] of marks.filter(({ page }) => page === index).flatMap(({ boxes }) => boxes)) {
    context.fillRect(left * scale, top * scale, (right - left) * scale, (bottom - top) * scale);
  }
  source.cleanup();
}

const sheetBoxes = () => [...$("sheets").querySelectorAll("input")];

function countSheets() {
  const count = sheetBoxes().filter(({ checked }) => checked).length;
  $("toggle-sheets").textContent = count ? "Select none" : "Select all";
  $("export-pages").textContent = `Export ${plural(count, "page")}`;
  $("export-pages").disabled = !count || (count === pages.length && !marks.length); // nothing would be removed
}

$("sheets").onchange = countSheets;
$("toggle-sheets").onclick = () => {
  const isEmpty = !sheetBoxes().some(({ checked }) => checked);
  for (const box of sheetBoxes()) box.checked = isEmpty;
  countSheets();
};
$("page-choice-cancel").onclick = () => $("page-choice").close();
$("page-choice").onclose = ({ target }) => {
  if (target.returnValue) {
    for (const [index, { checked }] of sheetBoxes().entries()) {
      pages[index].isLeftOut = !checked;
      pages[index].element.classList.toggle("left-out", !checked);
    }
    exportPages();
  }
  sheetsInView.disconnect();
  $("sheets").replaceChildren();
};

$("export").onclick = () => pages.length > 1 ? choosePages() : exportPages();

// ---- Export

function showProgress(fraction, label) {
  $("progress").textContent = label;
  $("progress").style.setProperty("--done", fraction);
  $("progress").ariaValueNow = Math.round(100 * fraction);
  $("progress").ariaValueText = label;
}

function exportKept(signal) {
  const kept = pages.filter(({ isLeftOut }) => !isLeftOut);
  const labels = labelMarks();
  const labelled = marks.filter(({ page }) => !pages[page].isLeftOut)
    .map((mark) => ({ page: kept.indexOf(pages[mark.page]), boxes: mark.boxes, label: labels.get(mark) }));
  return exportPdf(kept, labelled, (index) =>
    showProgress(index / kept.length, index < kept.length ? `Page ${index + 1} of ${kept.length}` : "Checking the result"),
  signal);
}

async function exportPages() {
  const controller = new AbortController();
  const save = $("save");
  URL.revokeObjectURL(save.href);
  save.hidden = true;
  $("output-close").textContent = "Cancel";
  $("report").textContent = "";
  showProgress(0, "Exporting");
  $("output").onclose = () => controller.abort();
  $("output").showModal();
  try {
    const result = photo ? await exportPhoto(photo, marks, controller.signal) : await exportKept(controller.signal);
    const file = new File([result], `redacted.${result.type.split("/")[1].replace("jpeg", "jpg")}`, { type: result.type });
    showProgress(1, file.name);
    const count = pages.filter(({ isLeftOut }) => !isLeftOut).length;
    const hasText = !photo && pages.some(({ isLeftOut, text }) => !isLeftOut && text.words.length);
    $("report").textContent = (photo ? "" : `${count < pages.length ? `${count} of ` : ""}${plural(pages.length, "page")}, `) +
      `${(file.size / 1e6).toFixed(1)} MB. Marked content is gone. ` +
      `${hasText ? "The text you can still see can be searched and copied. " : ""}Read through the file before you share it.`;
    save.download = file.name;
    save.href = URL.createObjectURL(file);
    save.hidden = false;
    save.focus();
    const canShare = isTouch && navigator.canShare?.({ files: [file] });
    save.textContent = canShare ? "Save or share" : "Save";
    save.onclick = canShare ? (event) => share(event, file) : null;
  } catch (error) {
    if (controller.signal.aborted) return;
    showProgress(0, "Export failed");
    $("report").textContent = `${error.message}. No file was made.`;
  }
  $("output-close").textContent = "Close";
}

async function share(event, file) {
  event.preventDefault();
  try {
    await navigator.share({ files: [file] });
  } catch (error) {
    if (error.name === "AbortError") return; // the person closed the share sheet
    $("save").onclick = null;
    $("save").click();
  }
}

navigator.serviceWorker?.register("sw.js");
