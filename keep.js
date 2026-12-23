// Keeping: decides which words may go into the new file as searchable text.
//
// A PDF can hold text that nobody sees: under a black box, white on white, behind
// a picture. Copying it would leak it, so a word is kept only when every letter is
// visible, no mark touches it and nothing else is written in the same place.

const REDACTED = "[redacted]"; // stands for marked words that have no label, so that a reader knows of the gap

const INVISIBLE_MODES = [3, 7]; // text rendering modes that draw nothing

// `text` comes from readText and `marks` are { boxes, label }, both in page points. The
// two images show the page drawn without and with its text, `scale` pixels per point.
// Returns words like those of `text`; the ones that stand for marked words have `isStandIn`.
export function wordsToKeep({ words, boxes }, marks, withoutText, withText, scale) {
  const lettersOf = ({ start, end }) =>
    Array.from({ length: end - start }, (_, i) => boxes.subarray(4 * (start + i), 4 * (start + i) + 4));

  const drawn = words.filter((word) => !INVISIBLE_MODES.includes(word.mode))
    .map((word) => ({ word, letters: lettersOf(word), box: boundsOf(lettersOf(word)) }));

  // Text typed over other text: which of the two is visible cannot be told, so
  // neither is kept. The same word drawn twice is only a way to make it bold.
  const isAmbiguous = (item, index) => drawn.some((other, otherIndex) =>
    other !== item && overlaps(item.box, other.box, 0) &&
    /[\p{L}\p{N}]/u.test(other.word.text) &&
    Math.max(item.word.size, other.word.size) < 2 * Math.min(item.word.size, other.word.size) &&
    (item.word.text !== other.word.text || otherIndex > index) &&
    item.letters.some((a) => other.letters.some((b) => overlaps(a, b, 0.5) || overlaps(b, a, 0.5))));

  const kept = [];
  let last = null; // the word before, if it was kept
  let lastMarks = []; // those on the last marked word
  for (const [index, item] of drawn.entries()) {
    const { word, letters } = item;
    // Marks are padded and may graze the letters around them, hence the margin.
    const touching = marks.filter(({ boxes }) => boxes.some((box) => letters.some((letter) => overlaps(letter, box, 0.2, 2))));
    if (touching.length) {
      const text = [...new Set(touching.map(({ label }) => label))].join("") || REDACTED;
      const goesOn = kept.at(-1)?.text === text && touching.some((mark) => lastMarks.includes(mark));
      if (!goesOn) kept.push({ ...word, text, isStandIn: true });
      last = null;
      lastMarks = touching;
    } else if (!letters.every((letter) => isVisible(letter, withoutText, withText, scale)) || isAmbiguous(item, index)) {
      last = null;
    } else if (last?.isJoined) {
      // Chinese and Japanese are read letter by letter, but written better as one run.
      const run = kept.at(-1);
      const length = Math.hypot(word.x - run.x, word.y - run.y) + word.length;
      kept[kept.length - 1] = { ...run, text: run.text + word.text, length, isJoined: word.isJoined };
      last = word;
    } else {
      kept.push(word);
      last = word;
    }
  }
  return kept;
}

// Whether `cover` takes more than a given share of the width and height of `box`,
// or more than `most` points of it.
const overlaps = (box, cover, share, most = Infinity) =>
  Math.min(box[2], cover[2]) - Math.max(box[0], cover[0]) > Math.min(share * (box[2] - box[0]), most) &&
  Math.min(box[3], cover[3]) - Math.max(box[1], cover[1]) > Math.min(share * (box[3] - box[1]), most);

const boundsOf = (list) => [
  Math.min(...list.map((box) => box[0])), Math.min(...list.map((box) => box[1])),
  Math.max(...list.map((box) => box[2])), Math.max(...list.map((box) => box[3])),
];

// A letter is visible if the page looks different without it. The sides of its box
// are left out, as the letters next to it may reach in.
function isVisible([left, top, right, bottom], before, after, scale) {
  const inset = 0.2 * (right - left);
  const [firstX, lastX] = [Math.max(0, Math.floor((left + inset) * scale)), Math.min(after.width, Math.ceil((right - inset) * scale))];
  const [firstY, lastY] = [Math.max(0, Math.floor(top * scale)), Math.min(after.height, Math.ceil(bottom * scale))];
  for (let y = firstY; y < lastY; y++) {
    for (let x = firstX; x < lastX; x++) {
      const i = 4 * (y * after.width + x);
      const change = Math.abs(before.data[i] - after.data[i]) + Math.abs(before.data[i + 1] - after.data[i + 1]) +
        Math.abs(before.data[i + 2] - after.data[i + 2]);
      if (change > 32) return true;
    }
  }
  return false;
}
