// ---------------------------------------------------------------------------
// Data layer: Firebase setup, live data, and every write the app makes.
//
// Data model (three Firestore collections, shared by the whole household):
//   locations/{id}  { name }
//   boxes/{id}      { code: "B007", num: 7, label, locationId, parentBoxId, full, owner, notes }
//   items/{id}      { name, qty, fragile, owner, notes, boxId OR locationId }
//
// A box is either in a place (locationId) or inside another box (parentBoxId),
// never both. Same for an item: it's in a box (boxId), or stored loose in a
// place with no box (locationId), like a treadmill in the storage unit.
// "full" is just a flag you set when a box can't take more.
// "owner" is one of OWNERS, or null/missing for "no owner set" (see "ownership").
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
  serverTimestamp, connectFirestoreEmulator, getDocsFromServer,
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

// ---------------- ownership ----------------

// The same names are listed in firestore.rules; change both together.
export const OWNERS = ["Spencer", "Elizabeth", "Shared"];

/**
 * The box that decides who owns whatever is in box `boxId`: that box, or one it
 * sits inside, if it has an owner. If several do, the outermost one wins,
 * because a box's owner covers everything in it.
 *
 * This is worked out when needed rather than copied onto each item, so items
 * added or moved in later are covered without any extra writes.
 */
export function owningBox(boxId) {
  let found = null;
  const seen = new Set();
  for (let b = store.boxes.get(boxId); b && !seen.has(b.id); b = store.boxes.get(b.parentBoxId)) {
    seen.add(b.id);
    if (b.owner) found = b;
  }
  return found;
}
/** Who a box or item belongs to, or "" if nobody is set. */
export const boxOwner = (b) => owningBox(b.id)?.owner || "";
export const itemOwner = (i) => owningBox(i.boxId)?.owner || i.owner || "";

/**
 * Taking something out of an owned box shouldn't make it nobody's. If it's
 * going somewhere with no owner and has none of its own, it keeps the one it had.
 */
function keepOwner(rec, owner, destBoxId) {
  return rec && !rec.owner && owner && !owningBox(destBoxId) ? { owner } : {};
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

export function addBox({ label, locationId, owner = null, notes = "" }) {
  const ref = newRef("boxes");
  const num = nextBoxNumber();
  fire(setDoc(ref, {
    num, code: formatCode(num), label: label.trim(), locationId: locationId || null, parentBoxId: null, full: false,
    owner: owner || null, notes: notes.trim(), createdAt: serverTimestamp(), ...stamp(),
  }));
  return ref.id;
}
export function updateBox(id, fields) {
  fire(updateDoc(doc(db, "boxes", id), { ...fields, ...stamp() }));
}
/** Move a box to a place ({ locationId }) or inside another box ({ parentBoxId }). */
export function moveBox(id, { locationId = null, parentBoxId = null }) {
  const box = store.boxes.get(id);
  updateBox(id, {
    locationId: parentBoxId ? null : locationId || null, parentBoxId: parentBoxId || null,
    ...keepOwner(box, box && boxOwner(box), parentBoxId),
  });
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

export function addItem({ name, qty = 1, fragile = false, owner = null, notes = "", boxId = null, locationId = null }) {
  const ref = newRef("items");
  fire(setDoc(ref, {
    name: name.trim(), qty: Number(qty) || 1, fragile: !!fragile, owner: owner || null, notes: notes.trim(),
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
  const to = spotFields(spot);
  for (const id of ids) {
    const item = store.items.get(id);
    batch.update(doc(db, "items", id), { ...to, ...keepOwner(item, item && itemOwner(item), to.boxId), ...stamp() });
  }
  fire(batch.commit());
}
export function setItemsOwner(ids, owner) {
  const batch = writeBatch(db);
  for (const id of ids) batch.update(doc(db, "items", id), { owner: owner || null, ...stamp() });
  fire(batch.commit());
}
export function deleteItem(id) {
  fire(deleteDoc(doc(db, "items", id)));
}

// ---------------- one-time import ----------------

/**
 * Load an inventory file (see README "Importing") into Firestore.
 *
 * Safe to run twice: every imported record gets a fixed ID ("imp-<key>"), and
 * records that already exist are skipped, so nothing is duplicated and edits
 * you made in the app after the first import are not overwritten.
 *
 * Unlike normal edits this one waits for the server, so it needs a connection.
 */
export async function importData(data, onProgress = () => {}) {
  if (data?.format !== "box-tracker-import") throw new Error("This isn't a Box Tracker import file.");
  const id = (key) => "imp-" + String(key).replace(/[^A-Za-z0-9_-]/g, "-");
  const result = { created: 0, skipped: 0, renumbered: [] };

  // Places: reuse one you already made with the same name.
  const locIds = new Map();
  const ops = [];
  for (const l of data.locations || []) {
    const existing = [...store.locations.values()].find(
      (x) => x.name.trim().toLowerCase() === l.name.trim().toLowerCase());
    if (existing) { locIds.set(l.key, existing.id); result.skipped++; continue; }
    locIds.set(l.key, id(l.key));
    ops.push(["locations", id(l.key), { name: l.name.trim() }]);
  }

  // Boxes: keep the file's code (B001…) unless a different box already has it;
  // only a clashing box gets a new number, after every code in use or in the file.
  const usedCodes = new Map([...store.boxes.values()].map((b) => [b.code, b.id]));
  const codeNum = (c) => parseInt(String(c || "").replace(/\D/g, ""), 10) || 0;
  let next = Math.max(nextBoxNumber(), ...(data.boxes || []).map((b) => codeNum(b.code) + 1));
  for (const b of data.boxes || []) {
    const docId = id(b.key);
    if (store.boxes.has(docId)) { result.skipped++; continue; }
    let code = b.code;
    let num = codeNum(code);
    if (!code || (usedCodes.has(code) && usedCodes.get(code) !== docId)) {
      num = next++;
      code = formatCode(num);
      result.renumbered.push(`${b.label} is ${code}`);
    }
    usedCodes.set(code, docId);
    ops.push(["boxes", docId, {
      num, code, label: b.label || "", notes: b.notes || "", full: !!b.full,
      locationId: b.parent ? null : (locIds.get(b.location) || null),
      parentBoxId: b.parent ? id(b.parent) : null,
    }]);
  }

  for (const i of data.items || []) {
    const docId = id(i.key);
    if (store.items.has(docId)) { result.skipped++; continue; }
    ops.push(["items", docId, {
      name: i.name, qty: Number(i.qty) || 1, fragile: !!i.fragile, notes: i.notes || "",
      boxId: i.box ? id(i.box) : null,
      locationId: i.box ? null : (locIds.get(i.location) || null),
    }]);
  }

  // Firestore allows up to 500 writes per batch.
  for (let start = 0; start < ops.length; start += 400) {
    const batch = writeBatch(db);
    for (const [col, docId, fields] of ops.slice(start, start + 400)) {
      batch.set(doc(db, col, docId), { ...fields, createdAt: serverTimestamp(), ...stamp() });
    }
    await batch.commit();
    result.created += Math.min(400, ops.length - start);
    onProgress(result.created, ops.length);
  }
  return result;
}

// ---------------- backup and restore ----------------

const BACKUP_FORMAT = "box-tracker-backup";
// Places first, then boxes, then items, so containers are restored before contents.
const COLLECTIONS = ["locations", "boxes", "items"];
const TIME_FIELDS = ["createdAt", "updatedAt"];

/**
 * Read all three collections from the server, not the phone's saved copy. The
 * saved copy can be out of date or half-loaded, which would make a backup with
 * holes, or make a restore think a record is gone when it isn't.
 */
async function readServer() {
  const snaps = await Promise.all(COLLECTIONS.map((name) => getDocsFromServer(collection(db, name))));
  return Object.fromEntries(COLLECTIONS.map((name, n) =>
    [name, new Map(snaps[n].docs.map((d) => [d.id, d.data()]))]));
}

/** The whole inventory as a plain object, ready to save as a JSON file. */
export async function makeBackup() {
  const all = await readServer();
  const backup = { format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString() };
  for (const name of COLLECTIONS) {
    backup[name] = [...all[name]].map(([id, fields]) => {
      const rec = { id, ...fields };
      for (const f of TIME_FIELDS) if (rec[f]) rec[f] = rec[f].toDate().toISOString();
      return rec;
    });
  }
  return backup;
}

export const isBackup = (data) => data?.format === BACKUP_FORMAT;

/** Records that are in the backup but no longer in the app: { locations, boxes, items }. */
export async function findMissing(backup) {
  if (!isBackup(backup) || backup.version !== 1) throw new Error("This isn't a backup file this app can read.");
  for (const name of COLLECTIONS) {
    if (!Array.isArray(backup[name]) || backup[name].some((r) => typeof r?.id !== "string" || !r.id || r.id.includes("/"))) {
      throw new Error("This backup file is damaged.");
    }
  }
  const now = await readServer();
  return Object.fromEntries(COLLECTIONS.map((name) => [name, backup[name].filter((r) => !now[name].has(r.id))]));
}

/**
 * Put back the chosen missing records (ids = a Set of their IDs) under their
 * original IDs, so printed QR labels and "which box is it in" links still work.
 * If something's box or place is missing too, that comes back with it.
 * Records that still exist are never touched.
 */
export async function restoreBackup(backup, ids) {
  const missing = await findMissing(backup); // check again: it may have changed since the list was shown
  const boxes = new Map(missing.boxes.map((b) => [b.id, b]));
  const wanted = new Set(ids);
  const addContainers = (rec) => {
    if (rec.locationId) wanted.add(rec.locationId);
    for (const boxId of [rec.boxId, rec.parentBoxId]) {
      if (!boxes.has(boxId) || wanted.has(boxId)) continue;
      wanted.add(boxId);
      addContainers(boxes.get(boxId));
    }
  };
  for (const rec of [...missing.boxes, ...missing.items]) if (ids.has(rec.id)) addContainers(rec);

  // A new box may have been given a deleted box's code; the restored one then gets the next free code.
  const usedCodes = new Set([...store.boxes.values()].map((b) => b.code));
  let next = Math.max(nextBoxNumber(), ...backup.boxes.map((b) => (b.num || 0) + 1));
  const renumbered = [];
  const ops = [];
  for (const name of COLLECTIONS) {
    for (const { id, ...fields } of missing[name]) {
      if (!wanted.has(id)) continue;
      if (name === "boxes") {
        if (usedCodes.has(fields.code)) {
          const old = fields.code;
          fields.num = next++;
          fields.code = formatCode(fields.num);
          renumbered.push(`${fields.label || "the box"} was ${old}, now ${fields.code}`);
        }
        usedCodes.add(fields.code);
      }
      ops.push([name, id, {
        ...fields, createdAt: fields.createdAt ? new Date(fields.createdAt) : serverTimestamp(), ...stamp(),
      }]);
    }
  }
  for (let start = 0; start < ops.length; start += 400) {
    const batch = writeBatch(db);
    for (const [col, id, fields] of ops.slice(start, start + 400)) batch.set(doc(db, col, id), fields);
    await batch.commit();
  }
  return { restored: ops.length, renumbered };
}
