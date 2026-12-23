# docs redactor

A small web app to permanently remove text and images from a PDF or a photo, right in your browser. The file never leaves your device.

**[Open the app](https://alecerutti.github.io/docs-redactor/)**

![A letter with names marked for redaction and the Find panel open](screenshot.png)

- **Mark:** select text, draw a box or a freehand line, or search for a word and mark every match. Highlights and underlines already in the PDF become marks too.
- **Review:** click a mark to remove it, and preview the result in black.
- **Export:** choose the pages to keep and download the redacted file.

## How redaction works

The app doesn't edit your original file. It builds a new one.

1. **Convert:** each page becomes an image at about 200 dpi.
2. **Redact:** marked areas are replaced with solid black, plus a small margin. Nothing is left underneath.
3. **Rebuild:** the new PDF contains only those images, plus the words you can still see as searchable text. Marked words become `[redacted]`, or a letter such as `[A]` if you marked them with Find. Hidden text, metadata, annotations, forms, links and attachments are not copied.
4. **Check:** the new file is reopened and verified. If the page count is wrong or it holds any text it shouldn't, you don't get the file.

Photos stay photos: marks are burned into a new PNG if you opened a PNG, or a new JPEG if you opened a JPEG or WebP. Metadata, such as where the photo was taken, is not copied.

## Limits

- **Find only reads real text.** It misses scans, photos, letters drawn as shapes and text stored in scrambled form. You get a warning for pages with images or no text, but always read the result before sharing it.
- **Matches stop at the page break.** A phrase that continues on the next page isn't found as one match.
- **Bars hint at length.** A black bar still shows roughly how long the hidden text was.
- **Letters link matches.** Words marked with the same Find search share a letter, so readers can tell they match.
- **Resolution can drop.** Very large pages, or phones low on memory, get a lower resolution.

## Run it locally

There is nothing to install or build. Serve the folder with any static server:

```sh
python -m http.server
```

Then open <http://localhost:8000>.

## The code

| File | Purpose |
| --- | --- |
| `read.js` | Opens a PDF, locates every letter, finds text |
| `keep.js` | Decides which words may stay as text |
| `write.js` | Draws the pages, burns in the marks, writes and checks the new PDF |
| `app.js` | The interface |
| `sw.js` | Offline copy |

The only dependency is [pdf.js](https://mozilla.github.io/pdf.js/), unmodified, in `vendor/`.

## License

[MIT](LICENSE). pdf.js is under the Apache License 2.0; the licenses of the fonts and decoders it includes are next to them in `vendor/`.