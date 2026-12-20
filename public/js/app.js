// ---------------------------------------------------------------------------
// Box Tracker: screens and navigation.
//
// The app is one page. The part after "#" in the address picks the screen:
//   #/              boxes grouped by place, plus search
//   #/box/<id>      one box: its items, add / move / edit
//   #/locations     the places boxes live (garage, attic, storage unit...)
//   #/labels        printable QR labels; #/labels/<id> preselects one box
//
// Each screen has mount() to draw it once and update() to redraw only the
// lists when data changes, so a sync never steals the text box you're typing in.
// ---------------------------------------------------------------------------

import * as db from "./db.js";
import { store } from "./db.js";
import qrcode from "./vendor/qrcode.mjs";

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");

// ---------------- small helpers ----------------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const byName = (a, b) => (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
const byNum = (a, b) => (a.num || 0) - (b.num || 0);

const sortedLocations = () => [...store.locations.values()].sort(byName);
const sortedBoxes = () => [...store.boxes.values()].sort(byNum);
const itemsIn = (boxId) => [...store.items.values()].filter((i) => i.boxId === boxId).sort(byName);
const locationName = (id) => store.locations.get(id)?.name || "No place set";

// A box can sit in a place, or inside another box (a "box within a box").
// These follow the chain up to the outermost box to find the actual place.
function outerBox(b) {
  const seen = new Set();
  while (b?.parentBoxId && store.boxes.has(b.parentBoxId) && !seen.has(b.id)) {
    seen.add(b.id);
    b = store.boxes.get(b.parentBoxId);
  }
  return b;
}
const placeIdOf = (b) => outerBox(b)?.locationId || "";
/** "Storage Unit", or "inside B001 · Storage Unit" for a nested box. */
function whereBox(b) {
  const parent = b.parentBoxId && store.boxes.get(b.parentBoxId);
  const place = locationName(placeIdOf(b));
  return parent ? `inside ${parent.code} · ${place}` : place;
}
const childBoxes = (id) => sortedBoxes().filter((b) => b.parentBoxId === id);
const fullBadge = (b) => (b.full ? ` <span class="badge">Full</span>` : "");
const fragileBadge = (i) => (i.fragile ? ` <span class="badge fragile">Fragile</span>` : "");

const boxTitle = (b) => `${b.code}${b.label ? " · " + b.label : ""}`;

function countItemsByBox() {
  const counts = new Map();
  for (const i of store.items.values()) counts.set(i.boxId, (counts.get(i.boxId) || 0) + 1);
  return counts;
}

function boxUrl(id) {
  return `${location.origin}/#/box/${id}`;
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

db.setWriteErrorHandler((err) => {
  console.error(err);
  toast(err.code === "permission-denied"
    ? "Not saved: this account isn't allowed to make changes."
    : "Not saved: " + (err.message || err));
});

/**
 * Show a form in a popup. Resolves with { action, data } where action is
 * "ok", "delete" or "cancel", and data is the form's values.
 */
function formDialog({ title, body, submit = "Save", danger = null }) {
  const dlg = $("#dlg");
  dlg.innerHTML = `
    <form method="dialog" class="dialog-form">
      <h2>${esc(title)}</h2>
      ${body}
      <div class="dialog-actions">
        ${danger ? `<button value="delete" class="danger" formnovalidate>${esc(danger)}</button>` : ""}
        <span class="spacer"></span>
        <button value="cancel" class="secondary" formnovalidate>Cancel</button>
        <button value="ok" class="primary">${esc(submit)}</button>
      </div>
    </form>`;
  return new Promise((resolve) => {
    dlg.returnValue = "";
    dlg.addEventListener("close", () => {
      const data = Object.fromEntries(new FormData(dlg.querySelector("form")));
      resolve({ action: dlg.returnValue || "cancel", data });
    }, { once: true });
    dlg.showModal();
    dlg.querySelector("input:not([type=hidden]), select, textarea")?.focus();
  });
}

const locationOptions = (selected) =>
  `<option value="">No place set</option>` +
  sortedLocations().map((l) =>
    `<option value="${esc(l.id)}" ${l.id === selected ? "selected" : ""}>${esc(l.name)}</option>`).join("");

const boxOptions = (selected) =>
  sortedBoxes().map((b) =>
    `<option value="${esc(b.id)}" ${b.id === selected ? "selected" : ""}>${esc(boxTitle(b))} (${esc(whereBox(b))})</option>`).join("");

// ---------------- shared dialogs ----------------

async function newBoxDialog(presetLocationId = "") {
  const code = db.formatCode(db.nextBoxNumber());
  const { action, data } = await formDialog({
    title: `New box ${code}`,
    submit: "Create box",
    body: `
      <label>What's in it, in a few words
        <input name="label" placeholder="e.g. Christmas decorations" maxlength="80"></label>
      <label>Where it lives
        <select name="locationId">${locationOptions(presetLocationId)}</select></label>
      <p class="hint">Write <strong>${code}</strong> on the box, or print a QR label later.</p>`,
  });
  if (action !== "ok") return;
  const id = db.addBox({ label: data.label, locationId: data.locationId });
  location.hash = `#/box/${id}`;
}

async function newLocationDialog() {
  const { action, data } = await formDialog({
    title: "New place",
    submit: "Add place",
    body: `<label>Name <input name="name" required maxlength="80" placeholder="e.g. Garage, shelf 2"></label>`,
  });
  if (action === "ok" && data.name.trim()) {
    db.addLocation(data.name);
    toast(`Added ${data.name.trim()}`);
  }
}

async function itemDialog(item) {
  const { action, data } = await formDialog({
    title: "Edit item",
    danger: "Delete",
    body: `
      <label>Item <input name="name" required maxlength="200" value="${esc(item.name)}"></label>
      <label>How many <input name="qty" type="number" min="1" inputmode="numeric" value="${esc(item.qty || 1)}"></label>
      <label class="check"><input type="checkbox" name="fragile" ${item.fragile ? "checked" : ""}> Fragile</label>
      <label>Notes <textarea name="notes" rows="2" maxlength="500" placeholder="e.g. wrapped in the blue towel">${esc(item.notes)}</textarea></label>
      <label>In box <select name="boxId">${boxOptions(item.boxId)}</select></label>`,
  });
  if (action === "delete") {
    db.deleteItem(item.id);
    toast(`Deleted ${item.name}`);
  } else if (action === "ok") {
    db.updateItem(item.id, {
      name: data.name.trim(), qty: Number(data.qty) || 1, fragile: data.fragile === "on",
      notes: data.notes.trim(), boxId: data.boxId,
    });
    if (data.boxId !== item.boxId) toast(`Moved to ${boxTitle(store.boxes.get(data.boxId))}`);
  }
}

// ---------------- screens ----------------

// Remembered across screens so "back" from a box keeps your search.
let searchText = "";

const screens = {};

screens.home = {
  mount() {
    view.innerHTML = `
      <div class="searchbar">
        <input id="q" type="search" placeholder="Find an item or box…" autocomplete="off"
          enterkeyhint="search" value="${esc(searchText)}" aria-label="Search">
      </div>
      <div class="toolbar">
        <button id="newBox" class="primary">+ New box</button>
      </div>
      <div id="results"></div>`;
    $("#q").addEventListener("input", (e) => { searchText = e.target.value; this.update(); });
    $("#newBox").addEventListener("click", () => newBoxDialog());
    this.update();
  },
  update() {
    const out = $("#results");
    if (!out) return;
    if (!Object.values(store.loaded).every(Boolean)) {
      out.innerHTML = `<p class="muted center">Loading…</p>`;
      return;
    }
    const q = searchText.trim().toLowerCase();
    out.innerHTML = q ? renderSearch(q) : renderBoxList();
  },
};

function renderBoxList() {
  const boxes = sortedBoxes();
  if (!boxes.length) {
    return `<div class="empty">
      <p><strong>No boxes yet.</strong></p>
      <p>Tap <em>+ New box</em>, then list what you pack into it.
      ${store.locations.size ? "" : `It also helps to add your <a href="#/locations">places</a> (garage, attic…) first.`}</p>
    </div>`;
  }
  const counts = countItemsByBox();
  const groups = new Map();
  for (const b of boxes) {
    const key = store.locations.has(placeIdOf(b)) ? placeIdOf(b) : "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  const order = [...sortedLocations().map((l) => l.id), ""].filter((k) => groups.has(k));
  return order.map((key) => `
    <section class="group">
      <h2>${esc(key ? locationName(key) : "No place set")} <span class="muted">(${groups.get(key).length})</span></h2>
      <ul class="list">
        ${groups.get(key).map((b) => `
          <li><a class="row" href="#/box/${esc(b.id)}">
            <span class="code">${esc(b.code)}</span>
            <span class="grow">${esc(b.label || "Untitled box")}${fullBadge(b)}${b.parentBoxId ? `<span class="where">${esc(whereBox(b))}</span>` : ""}</span>
            <span class="muted">${plural(counts.get(b.id) || 0, "item")}</span>
          </a></li>`).join("")}
      </ul>
    </section>`).join("");
}

function renderSearch(q) {
  // Every word you type must appear somewhere (item name, notes, box code or
  // box label), so "red lights" finds "Lights, red (outdoor)".
  const words = q.split(/\s+/).filter(Boolean);
  const matches = (text) => words.every((w) => text.includes(w));

  const boxHits = sortedBoxes().filter((b) =>
    matches(`${b.code} ${b.label} ${b.notes}`.toLowerCase()));
  const itemHits = [...store.items.values()].filter((i) => {
    const b = store.boxes.get(i.boxId);
    return matches(`${i.name} ${i.notes} ${b?.code ?? ""} ${b?.label ?? ""}`.toLowerCase());
  }).sort(byName);

  if (!boxHits.length && !itemHits.length) {
    return `<div class="empty"><p>Nothing matches “${esc(q)}”.</p></div>`;
  }
  let html = "";
  if (itemHits.length) {
    html += `<section class="group"><h2>Items <span class="muted">(${itemHits.length})</span></h2><ul class="list">
      ${itemHits.slice(0, 200).map((i) => {
        const b = store.boxes.get(i.boxId);
        return `<li><a class="row" href="#/box/${esc(i.boxId)}">
          <span class="grow"><strong>${esc(i.name)}</strong>${i.qty > 1 ? ` <span class="muted">×${esc(i.qty)}</span>` : ""}${fragileBadge(i)}
            <span class="where">${b ? `${esc(boxTitle(b))} · <span class="place">${esc(whereBox(b))}</span>` : "Box missing"}</span>
          </span>
          <span class="code">${esc(b?.code ?? "?")}</span>
        </a></li>`;
      }).join("")}
    </ul></section>`;
  }
  if (boxHits.length) {
    html += `<section class="group"><h2>Boxes <span class="muted">(${boxHits.length})</span></h2><ul class="list">
      ${boxHits.map((b) => `<li><a class="row" href="#/box/${esc(b.id)}">
        <span class="code">${esc(b.code)}</span>
        <span class="grow">${esc(b.label || "Untitled box")}${fullBadge(b)}<span class="where place">${esc(whereBox(b))}</span></span>
      </a></li>`).join("")}
    </ul></section>`;
  }
  return html;
}

screens.box = {
  mount(id) {
    this.id = id;
    this.selecting = false;
    this.selected = new Set();
    view.innerHTML = `
      <div id="boxHead"></div>
      <form id="addItem" class="add-row" autocomplete="off">
        <input name="name" placeholder="Add an item…" required maxlength="200" enterkeyhint="done" aria-label="Item name">
        <input name="qty" type="number" min="1" value="1" inputmode="numeric" aria-label="How many" class="qty">
        <label class="fragile-toggle"><input type="checkbox" name="fragile"> Fragile</label>
        <button class="primary">Add</button>
      </form>
      <div id="boxItems"></div>`;
    $("#addItem").addEventListener("submit", (e) => {
      e.preventDefault();
      const f = e.target;
      if (!f.name.value.trim()) return;
      db.addItem({ name: f.name.value, qty: f.qty.value, fragile: f.fragile.checked, boxId: this.id });
      // Keep the keyboard up so you can type the next thing you pack.
      f.name.value = "";
      f.qty.value = 1;
      f.fragile.checked = false;
      f.name.focus();
    });
    view.addEventListener("click", this.onClick = (e) => this.click(e));
    this.update();
  },
  unmount() {
    view.removeEventListener("click", this.onClick);
  },
  update() {
    const box = store.boxes.get(this.id);
    if (!box) {
      $("#boxHead").innerHTML = store.loaded.boxes
        ? `<div class="empty"><p>This box doesn't exist anymore.</p><p><a href="#/">Back to boxes</a></p></div>`
        : `<p class="muted">Loading…</p>`;
      $("#addItem").hidden = true;
      $("#boxItems").innerHTML = "";
      return;
    }
    $("#addItem").hidden = false;
    const items = itemsIn(this.id);
    // Drop selections for items that were moved or deleted meanwhile.
    for (const sid of this.selected) if (!items.some((i) => i.id === sid)) this.selected.delete(sid);

    $("#boxHead").innerHTML = `
      <a href="#/" class="back">‹ All boxes</a>
      <div class="box-head">
        <div class="code big">${esc(box.code)}</div>
        <div class="grow">
          <h1>${esc(box.label || "Untitled box")}${fullBadge(box)}</h1>
          <div class="place">📍 ${box.parentBoxId && store.boxes.has(box.parentBoxId)
            ? `Inside <a href="#/box/${esc(box.parentBoxId)}">${esc(boxTitle(store.boxes.get(box.parentBoxId)))}</a> · ${esc(locationName(placeIdOf(box)))}`
            : esc(locationName(box.locationId))}</div>
          ${box.notes ? `<p class="muted">${esc(box.notes)}</p>` : ""}
        </div>
      </div>
      <div class="toolbar">
        <button data-act="moveBox" class="secondary">Move box</button>
        <button data-act="editBox" class="secondary">Edit</button>
        <a href="#/labels/${esc(box.id)}" class="button secondary">Print label</a>
      </div>`;

    const kids = childBoxes(this.id);
    const kidsHtml = kids.length ? `
      <h2>Boxes inside this one</h2>
      <ul class="list nested">${kids.map((b) => `<li><a class="row" href="#/box/${esc(b.id)}">
        <span class="code">${esc(b.code)}</span><span class="grow">${esc(b.label || "Untitled box")}${fullBadge(b)}</span>
        <span class="muted">${plural(itemsIn(b.id).length, "item")}</span></a></li>`).join("")}</ul>` : "";
    if (!items.length) {
      $("#boxItems").innerHTML = kidsHtml + `<div class="empty"><p>No loose items. Type above to add what's inside.</p></div>`;
      return;
    }
    $("#boxItems").innerHTML = kidsHtml + `
      <div class="list-head">
        <h2>${items.length} item${items.length === 1 ? "" : "s"}</h2>
        ${this.selecting
          ? `<span><button data-act="moveSelected" class="primary" ${this.selected.size ? "" : "disabled"}>Move ${this.selected.size || ""} to…</button>
             <button data-act="cancelSelect" class="secondary">Done</button></span>`
          : `<button data-act="startSelect" class="link">Move several…</button>`}
      </div>
      <ul class="list">
        ${items.map((i) => `
          <li><div class="row ${this.selecting ? "" : "tappable"}" data-item="${esc(i.id)}">
            ${this.selecting ? `<input type="checkbox" data-check="${esc(i.id)}" ${this.selected.has(i.id) ? "checked" : ""} aria-label="Select ${esc(i.name)}">` : ""}
            <span class="grow">${esc(i.name)}${fragileBadge(i)}${i.notes ? `<span class="where">${esc(i.notes)}</span>` : ""}</span>
            ${i.qty > 1 ? `<span class="muted">×${esc(i.qty)}</span>` : ""}
          </div></li>`).join("")}
      </ul>`;
  },
  async click(e) {
    const box = store.boxes.get(this.id);
    if (!box) return;
    const check = e.target.closest("[data-check]");
    if (check) {
      check.checked ? this.selected.add(check.dataset.check) : this.selected.delete(check.dataset.check);
      return this.update();
    }
    const row = e.target.closest("[data-item]");
    if (row && this.selecting) {
      const id = row.dataset.item;
      this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
      return this.update();
    }
    if (row) return itemDialog(store.items.get(row.dataset.item));

    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "startSelect") { this.selecting = true; this.selected.clear(); this.update(); }
    if (act === "cancelSelect") { this.selecting = false; this.selected.clear(); this.update(); }
    if (act === "moveSelected") await this.moveSelected();
    if (act === "moveBox") await moveBoxDialog(box);
    if (act === "editBox") await editBoxDialog(box);
  },
  async moveSelected() {
    const others = sortedBoxes().filter((b) => b.id !== this.id);
    if (!others.length) return toast("Create another box first.");
    const { action, data } = await formDialog({
      title: `Move ${this.selected.size} item${this.selected.size === 1 ? "" : "s"}`,
      submit: "Move",
      body: `<label>To box <select name="boxId">${boxOptions(others[0].id)}</select></label>`,
    });
    if (action !== "ok" || data.boxId === this.id) return;
    db.moveItems([...this.selected], data.boxId);
    toast(`Moved to ${boxTitle(store.boxes.get(data.boxId))}`);
    this.selecting = false;
    this.selected.clear();
    this.update();
  },
};

async function moveBoxDialog(box) {
  // A box can't go inside itself or inside a box that's already inside it.
  const isInside = (b) => { for (let x = b; x; x = store.boxes.get(x.parentBoxId)) if (x.id === box.id) return true; return false; };
  const targets = sortedBoxes().filter((b) => !isInside(b));
  const current = box.parentBoxId ? `box:${box.parentBoxId}` : `loc:${box.locationId || ""}`;
  const opt = (value, text) => `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${esc(text)}</option>`;
  const { action, data } = await formDialog({
    title: `Move ${box.code}`,
    submit: "Move",
    body: `<label>To <select name="dest">
        <optgroup label="A place">
          ${opt("loc:", "No place set")}
          ${sortedLocations().map((l) => opt(`loc:${l.id}`, l.name)).join("")}
        </optgroup>
        ${targets.length ? `<optgroup label="Inside another box">
          ${targets.map((b) => opt(`box:${b.id}`, `Inside ${boxTitle(b)}`)).join("")}
        </optgroup>` : ""}
      </select></label>
      <p class="hint">Need a new place? Add it under <a href="#/locations" onclick="this.closest('dialog').close()">Places</a>.</p>`,
  });
  if (action !== "ok" || data.dest === current) return;
  const [kind, id] = data.dest.split(":");
  if (kind === "box") db.moveBox(box.id, { parentBoxId: id });
  else db.moveBox(box.id, { locationId: id });
  toast(`${box.code} moved ${kind === "box" ? "inside " + store.boxes.get(id).code : "to " + locationName(id)}`);
}

async function editBoxDialog(box) {
  const empty = itemsIn(box.id).length === 0 && childBoxes(box.id).length === 0;
  const { action, data } = await formDialog({
    title: `Edit ${box.code}`,
    danger: empty ? "Delete box" : null,
    body: `
      <label>Box code <input name="code" required maxlength="12" value="${esc(box.code)}"></label>
      <label>What's in it <input name="label" maxlength="80" value="${esc(box.label)}"></label>
      <label class="check"><input type="checkbox" name="full" ${box.full ? "checked" : ""}> This box is full</label>
      <label>Notes <textarea name="notes" rows="2" maxlength="500" placeholder="e.g. inventory list taped on top">${esc(box.notes)}</textarea></label>
      ${empty ? "" : `<p class="hint">To delete this box, move or delete what's inside it first.</p>`}`,
  });
  if (action === "delete" && empty) {
    db.deleteBox(box.id);
    toast(`Deleted ${box.code}`);
    location.hash = "#/";
  } else if (action === "ok") {
    db.updateBox(box.id, {
      code: data.code.trim().toUpperCase(), label: data.label.trim(), notes: data.notes.trim(), full: data.full === "on",
    });
  }
}

screens.locations = {
  mount() {
    view.innerHTML = `
      <h1>Places</h1>
      <p class="muted">Where boxes live: garage, attic, storage unit, closet shelf…</p>
      <div class="toolbar"><button id="newLoc" class="primary">+ New place</button></div>
      <div id="locList"></div>`;
    $("#newLoc").addEventListener("click", newLocationDialog);
    $("#locList").addEventListener("click", (e) => {
      const id = e.target.closest("[data-loc]")?.dataset.loc;
      if (id) this.edit(store.locations.get(id));
    });
    this.update();
  },
  update() {
    const el = $("#locList");
    if (!el) return;
    const locs = sortedLocations();
    const boxCount = new Map();
    for (const b of store.boxes.values()) boxCount.set(b.locationId, (boxCount.get(b.locationId) || 0) + 1);
    el.innerHTML = locs.length
      ? `<ul class="list">${locs.map((l) => `
          <li><div class="row tappable" data-loc="${esc(l.id)}">
            <span class="grow">${esc(l.name)}</span>
            <span class="muted">${plural(boxCount.get(l.id) || 0, "box", "boxes")}</span>
          </div></li>`).join("")}</ul>`
      : `<div class="empty"><p>No places yet.</p></div>`;
  },
  async edit(loc) {
    const used = [...store.boxes.values()].some((b) => b.locationId === loc.id);
    const { action, data } = await formDialog({
      title: "Edit place",
      danger: used ? null : "Delete",
      body: `<label>Name <input name="name" required maxlength="80" value="${esc(loc.name)}"></label>
        ${used ? `<p class="hint">Boxes are stored here, so it can't be deleted. Move them first.</p>` : ""}`,
    });
    if (action === "delete" && !used) db.deleteLocation(loc.id);
    if (action === "ok" && data.name.trim()) db.renameLocation(loc.id, data.name);
  },
};

screens.labels = {
  mount(preselect) {
    this.selected = new Set(preselect ? [preselect] : []);
    view.innerHTML = `
      <div class="no-print">
        <h1>Print labels</h1>
        <p class="muted">Pick boxes, then print. Tape a label to each box; scanning the QR code with a phone camera opens that box in the app.</p>
        <div class="toolbar">
          <button data-act="all" class="secondary">Select all</button>
          <button data-act="none" class="secondary">Clear</button>
          <button data-act="print" class="primary">Print</button>
        </div>
        <ul class="list checklist" id="labelPick"></ul>
      </div>
      <div class="sheet" id="sheet"></div>`;
    view.addEventListener("click", this.onClick = (e) => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "all") { sortedBoxes().forEach((b) => this.selected.add(b.id)); this.update(); }
      if (act === "none") { this.selected.clear(); this.update(); }
      if (act === "print") {
        if (!this.selected.size) return toast("Pick at least one box.");
        window.print();
      }
    });
    view.addEventListener("change", this.onChange = (e) => {
      const id = e.target.dataset.pick;
      if (!id) return;
      e.target.checked ? this.selected.add(id) : this.selected.delete(id);
      this.renderSheet();
    });
    this.update();
  },
  unmount() {
    view.removeEventListener("click", this.onClick);
    view.removeEventListener("change", this.onChange);
  },
  update() {
    const pick = $("#labelPick");
    if (!pick) return;
    const boxes = sortedBoxes();
    pick.innerHTML = boxes.length
      ? boxes.map((b) => `<li><label class="row">
          <input type="checkbox" data-pick="${esc(b.id)}" ${this.selected.has(b.id) ? "checked" : ""}>
          <span class="code">${esc(b.code)}</span><span class="grow">${esc(b.label || "Untitled box")}</span>
        </label></li>`).join("")
      : `<li class="empty">No boxes yet.</li>`;
    this.renderSheet();
  },
  renderSheet() {
    const boxes = sortedBoxes().filter((b) => this.selected.has(b.id));
    $("#sheet").innerHTML = boxes.map((b) => `
      <div class="label">
        <div class="qr">${qrSvg(boxUrl(b.id))}</div>
        <div class="label-text">
          <div class="label-code">${esc(b.code)}</div>
          <div class="label-name">${esc(b.label)}</div>
        </div>
      </div>`).join("");
  },
};

function qrSvg(text) {
  const qr = qrcode(0, "M"); // 0 = pick the smallest size that fits; M = medium error correction
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
}

// ---------------- sign-in and setup screens ----------------

function showSetupNeeded() {
  view.innerHTML = `
    <div class="card">
      <h1>Almost there</h1>
      <p>The app isn't connected to Firebase yet. Paste your web app config into
      <code>public/js/firebase-config.js</code>, then deploy again. The README walks through it.</p>
    </div>`;
}

function showSignIn() {
  view.innerHTML = `
    <form id="login" class="card">
      <h1>Sign in</h1>
      <label>Email <input name="email" type="email" autocomplete="username" required></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
      <p id="loginErr" class="error" hidden></p>
      <button class="primary wide">Sign in</button>
      <button type="button" id="forgot" class="link">Forgot password?</button>
    </form>`;
  const form = $("#login");
  const err = $("#loginErr");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    const btn = form.querySelector("button.primary");
    btn.disabled = true;
    try {
      await db.signIn(form.email.value, form.password.value);
    } catch (ex) {
      err.textContent = ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found", "auth/invalid-email"].includes(ex.code)
        ? "That email and password don't match an account."
        : ex.code === "auth/network-request-failed"
          ? "No connection. You need signal the first time you sign in on a device."
          : ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  $("#forgot").addEventListener("click", async () => {
    if (!form.email.value) {
      err.textContent = "Type your email above first, then tap Forgot password.";
      err.hidden = false;
      return;
    }
    try {
      await db.resetPassword(form.email.value);
      toast("Password reset email sent (check spam too).");
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  });
}

function showNotAllowed() {
  view.innerHTML = `
    <div class="card">
      <h1>Not on the list</h1>
      <p>You're signed in as <strong>${esc(db.currentUser()?.email)}</strong>, but this account isn't
      allowed to see the household inventory. Add this account's user ID (<code>${esc(db.currentUser()?.uid)}</code>) to <code>firestore.rules</code> and deploy the rules again.</p>
      <button id="so" class="secondary">Sign out</button>
    </div>`;
  $("#so").addEventListener("click", () => db.signOutUser());
}

// ---------------- router ----------------

let current = null;
let signedIn = false;

function route() {
  if (!signedIn) return;
  if (store.error?.code === "permission-denied") {
    current?.unmount?.();
    current = null;
    return showNotAllowed();
  }
  const [, name = "", arg] = (location.hash || "#/").split("/");
  const screen = name === "box" && arg ? screens.box
    : name === "locations" ? screens.locations
    : name === "labels" ? screens.labels
    : screens.home;
  current?.unmount?.();
  current = screen;
  screen.mount(arg ? decodeURIComponent(arg) : undefined);
  document.querySelectorAll("[data-nav]").forEach((a) =>
    a.classList.toggle("active", a.dataset.nav === (name || "home")));
  window.scrollTo(0, 0);
}

function onData() {
  if (store.error?.code === "permission-denied") return route();
  current?.update();
}

window.addEventListener("hashchange", () => {
  $("#dlg").open && $("#dlg").close();
  route();
});

$("#signout").addEventListener("click", () => db.signOutUser());

function updateOnline() { $("#offline").hidden = navigator.onLine; }
window.addEventListener("online", updateOnline);
window.addEventListener("offline", updateOnline);
updateOnline();

if (!db.ready) {
  showSetupNeeded();
} else {
  db.onUser((user) => {
    signedIn = !!user;
    $("#nav").hidden = !user;
    if (user) {
      db.startSync(onData);
      route();
    } else {
      db.stopSync();
      current?.unmount?.();
      current = null;
      showSignIn();
    }
  });
}

// Register the service worker: it caches the app so it opens with no signal.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js");
}
