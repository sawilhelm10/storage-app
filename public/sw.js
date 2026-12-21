// ---------------------------------------------------------------------------
// Service worker: lets the app open with no signal (garage, basement, storage
// unit). It keeps a copy of the app's own files. The inventory data itself is
// cached separately by Firestore, so it is not handled here.
//
// When you change any app file, bump VERSION so phones pick up the new copy.
// ---------------------------------------------------------------------------

const VERSION = "v3";
const CACHE = `box-tracker-${VERSION}`;
const FB = "https://www.gstatic.com/firebasejs/13.5.1/";

const APP_FILES = [
  "/",
  "/index.html",
  "/css/styles.css",
  "/js/app.js",
  "/js/db.js",
  "/js/firebase-config.js",
  "/js/vendor/qrcode.mjs",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/favicon.svg",
  FB + "firebase-app.js",
  FB + "firebase-auth.js",
  FB + "firebase-firestore.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Firebase library files never change for a given version: cache first.
  if (url.href.startsWith(FB)) {
    event.respondWith(caches.match(req).then((hit) => hit || fetchAndCache(req)));
    return;
  }

  // Our own files: try the network (so updates show up), but if it takes
  // more than 3 seconds or fails, use the saved copy.
  if (url.origin === location.origin) {
    const key = req.mode === "navigate" ? "/index.html" : req;
    event.respondWith(networkThenCache(req, key));
  }
  // Everything else (Firestore, sign-in) goes straight to the network.
});

async function fetchAndCache(req, key = req) {
  const res = await fetch(req);
  if (res.ok) (await caches.open(CACHE)).put(key, res.clone());
  return res;
}

async function networkThenCache(req, key) {
  const cached = caches.match(key);
  const network = fetchAndCache(req, key);
  const timeout = new Promise((resolve) => setTimeout(resolve, 3000));
  const first = await Promise.race([network.catch(() => null), timeout]);
  if (first) return first;
  return (await cached) || network;
}
