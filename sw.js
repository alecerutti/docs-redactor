// Keeps a copy of the app for offline use. The network always comes first.

const CACHE = "docs-redactor";
const PDFJS = "vendor/pdfjs-6.5.438/";
const APP = ["./", "style.css", "app.js", "read.js", "keep.js", "write.js", "manifest.webmanifest", "icon.png"];

async function install() {
  const absolute = (path) => new URL(path, location).href;
  const files = await (await fetch(`${PDFJS}files.json`)).json();
  const app = APP.map(absolute);
  const library = files.map((file) => absolute(PDFJS + file));
  const cache = await caches.open(CACHE);
  await cache.addAll(app);
  // One at a time, skipping what is there: a burst of requests can fail on a weak
  // connection, and an interrupted install then resumes on the next visit.
  for (const url of library) if (!await cache.match(url)) await cache.add(url);
  for (const { url } of await cache.keys()) if (![...app, ...library].includes(url)) await cache.delete(url);
  await skipWaiting();
}

async function respond(request) {
  try {
    const response = await fetch(request, { cache: "no-cache" });
    if (response.ok) (await caches.open(CACHE)).put(request, response.clone());
    return response;
  } catch {
    const cached = await caches.match(request.mode === "navigate" ? "./" : request);
    return cached ?? Response.error();
  }
}

addEventListener("install", (event) => event.waitUntil(install()));
addEventListener("fetch", (event) => event.respondWith(respond(event.request)));
