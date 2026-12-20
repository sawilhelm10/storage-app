// ---------------------------------------------------------------------------
// Data layer: Firebase setup, live data, and every write the app makes.
//
// Data model (three Firestore collections, shared by the whole household):
//   locations/{id}  { name }
//   boxes/{id}      { code: "B007", num: 7, label, locationId, parentBoxId, full, notes }
//   items/{id}      { name, qty, fragile, notes, boxId OR locationId }
//
// A box is either in a place (locationId) or inside another box (parentBoxId),
// never both. Same for an item: it's in a box (boxId), or stored loose in a
// place with no box (locationId), like a treadmill in the storage unit.
// "full" is just a flag you set when a box can't take more.
//
// Why load everything instead of querying? A household inventory is small
// (hundreds to a few thousand items), so keeping it all in memory makes search
// instant, works offline, and keeps the code simple.
//
// Why writes are not awaited: when the phone is offline, Firestore applies the
// change locally right away (the screen updates) but the promise only resolves
// once the server confirms. Awaiting would freeze the app in a dead zone like
// a basement, so we fire the write and only report errors.
// ---------------------------------------------------------------------------

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut,
  sendPasswordResetEmail, connectAuthEmulator,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, writeBatch,
  serverTimestamp, connectFirestoreEmulator,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

export const configMissing = firebaseConfig.apiKey.startsWith("PASTE_");

// Local testing only: open http://localhost:5000/?emulator to use the
// Firebase emulators instead of the real database.
const useEmulators =
  ["localhost", "127.0.0.1"].includes(location.hostname) &&
  new URLSearchParams(location.search).has("emulator");

let auth, db;
if (!configMissing || useEmulators) {
  const app = initializeApp(useEmulators && configMissing
    ? { apiKey: "demo-key", projectId: "demo-storage-app", authDomain: "localhost" }
    : firebaseConfig);
  auth = getAuth(app);
  // persistentLocalCache = keep a copy of the data on the phone so the app
  // opens and searches with no signal. Multiple-tab manager lets two tabs
  // share that cache.
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
  if (useEmulators) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", 8080);
  }
}

/** False when the config hasn't been pasted in yet (app shows a setup note). */
export const ready = !!auth;

// ---------------- auth ----------------

export const onUser = (cb) => onAuthStateChanged(auth, cb);
export const signIn = (email, pw) => signInWithEmailAndPassword(auth, email.trim(), pw);
export const signOutUser = () => signOut(auth);
export const resetPassword = (email) => sendPasswordResetEmail(auth, email.trim());
export const currentUser = () => auth?.currentUser;

// ---------------- live data ----------------

// The in-memory copy of everything, kept current by Firestore listeners.
export const store = {
  locations: new Map(),
  boxes: new Map(),
  items: new Map(),
  loaded: { locations: false, boxes: false, items: false },
  error: null,
};

let unsubs = [];

/** Start listening to all three collections. onChange runs after any change. */
export function startSync(onChange) {
  stopSync();
  for (const name of ["locations", "boxes", "items"]) {
    const unsub = onSnapshot(
      collection(db, name),
      (snap) => {
        const map = new Map();
        snap.forEach((d) => map.set(d.id, { id: d.id, ...d.data() }));
        store[name] = map;
        store.loaded[name] = true;
        store.error = null;
        onChange();
      },
      (err) => {
        console.error(name, err);
        store.error = err;
        onChange();
      },
    );
    unsubs.push(unsub);
  }
}

export function stopSync() {
  unsubs.forEach((u) => u());
  unsubs = [];
  store.locations = new Map();
  store.boxes = new Map();
  store.items = new Map();
  store.loaded = { locations: false, boxes: false, items: false };
}

// ---------------- writes ----------------

let onWriteError = (err) => console.error(err);
export const setWriteErrorHandler = (fn) => { onWriteError = fn; };

/** Run a write without waiting for the server (see note at top). */
function fire(promise) {
  promise.catch((err) => onWriteError(err));
}

const stamp = () => ({
  updatedAt: serverTimestamp(),
  updatedBy: auth.currentUser?.email ?? null,
});

const newRef = (col) => doc(collection(db, col));

// Locations
export function addLocation(name) {
  const ref = newRef("locations");
  fire(setDoc(ref, { name: name.trim(), createdAt: serverTimestamp(), ...stamp() }));
  return ref.id;
}
export function renameLocation(id, name) {
  fire(updateDoc(doc(db, "locations", id), { name: name.trim(), ...stamp() }));
}
export function deleteLocation(id) {
  fire(deleteDoc(doc(db, "locations", id)));
}

// Boxes
/**
 * Next box number = highest existing number + 1, shown as B001, B002...
 * GUESS: computed on the phone, so if you and your wife create a box at the
 * exact same moment you could both get the same code. Rare enough for a
 * household; easy to fix by editing one of them.
 */
export function nextBoxNumber() {
  let max = 0;
  for (const b of store.boxes.values()) max = Math.max(max, b.num || 0);
  return max + 1;
}
export const formatCode = (n) => "B" + String(n).padStart(3, "0");

export function addBox({ label, locationId, notes = "" }) {
  const ref = newRef("boxes");
  const num = nextBoxNumber();
  fire(setDoc(ref, {
    num, code: formatCode(num), label: label.trim(), locationId: locationId || null, parentBoxId: null, full: false,
    notes: notes.trim(), createdAt: serverTimestamp(), ...stamp(),
  }));
  return ref.id;
}
export function updateBox(id, fields) {
  fire(updateDoc(doc(db, "boxes", id), { ...fields, ...stamp() }));
}
/** Move a box to a place ({ locationId }) or inside another box ({ parentBoxId }). */
export function moveBox(id, { locationId = null, parentBoxId = null }) {
  updateBox(id, { locationId: parentBoxId ? null : locationId || null, parentBoxId: parentBoxId || null });
}
export function deleteBox(id) {
  fire(deleteDoc(doc(db, "boxes", id)));
}

// Items
/** "box:<id>" or "loc:<id>" -> the fields that say where an item is. */
export function spotFields(spot) {
  const [kind, id] = spot.split(":");
  return kind === "box" ? { boxId: id, locationId: null } : { boxId: null, locationId: id || null };
}

export function addItem({ name, qty = 1, fragile = false, notes = "", boxId = null, locationId = null }) {
  const ref = newRef("items");
  fire(setDoc(ref, {
    name: name.trim(), qty: Number(qty) || 1, fragile: !!fragile, notes: notes.trim(),
    boxId: boxId || null, locationId: boxId ? null : locationId || null,
    createdAt: serverTimestamp(), ...stamp(),
  }));
  return ref.id;
}
export function updateItem(id, fields) {
  fire(updateDoc(doc(db, "items", id), { ...fields, ...stamp() }));
}
export function moveItems(ids, spot) {
  const batch = writeBatch(db);
  for (const id of ids) batch.update(doc(db, "items", id), { ...spotFields(spot), ...stamp() });
  fire(batch.commit());
}
export function deleteItem(id) {
  fire(deleteDoc(doc(db, "items", id)));
}
