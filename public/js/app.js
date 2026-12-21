// ---------------------------------------------------------------------------
// Box Tracker: screens and navigation.
//
// The app is one page. The part after "#" in the address picks the screen:
//   #/              boxes grouped by place, plus search
//   #/box/<id>      one box: its items, add / move / edit
//   #/place/<id>    one place: its boxes, plus items stored there with no box
//   #/locations     the places boxes live (garage, attic, storage unit...)
//   #/labels        printable QR labels; #/labels/<id> preselects one box
//   #/import        restore from a backup, or import an inventory file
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
// By the code shown on the box, not the stored num: num doesn't change when you
// edit a code. "numeric" puts B2 before B10.
const byCode = (a, b) => (a.code || "").localeCompare(b.code || "", undefined, { numeric: true, sensitivity: "base" });

const sortedLocations = () => [...store.locations.values()].sort(byName);
const sortedBoxes = () => [...store.boxes.values()].sort(byCode);
const itemsIn = (boxId) => [...store.items.values()].filter((i) => i.boxId === boxId).sort(byName);
/** Items sitting loose in a place, not in any box (treadmill, dining table…). */
const looseItemsAt = (locId) => [...store.items.values()].filter((i) => !i.boxId && i.locationId === locId).sort(byName);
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

const ownerBadge = (owner) => (owner ? ` <span class="badge owner">${esc(owner)}</span>` : "");
const ownerOptions = (selected = "", none = "No owner set") =>
  ["", ...db.OWNERS].map((o) =>
    `<option value="${esc(o)}" ${o === (selected || "") ? "selected" : ""}>${esc(o || none)}</option>`).join("");

const boxTitle = (b) => `${b.code}${b.label ? " · " + b.label : ""}`;

// Where an item is: a "spot" is either "box:<id>" or "loc:<id>" (loose in a place).
const itemSpot = (i) => (i.boxId ? `box:${i.boxId}` : `loc:${i.locationId || ""}`);
const spotName = (spot) => {
  const [kind, id] = spot.split(":");
  return kind === "box" ? boxTitle(store.boxes.get(id) || { code: "?" }) : locationName(id);
};
function itemWhere(i) {
  const b = i.boxId && store.boxes.get(i.boxId);
  if (i.boxId) return b ? (placeIdOf(b) || b.parentBoxId ? `${boxTitle(b)} · ${whereBox(b)}` : boxTitle(b)) : "Box missing";
  return `${locationName(i.locationId)} (not in a box)`;
}
const itemLink = (i) => (i.boxId ? `#/box/${i.boxId}` : `#/place/${i.locationId}`);
function spotOptions(selected, excludeSpot = "") {
  const opt = (value, text) => value === excludeSpot ? ""
    : `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(text)}</option>`;
  return `
    <optgroup label="In a box">${sortedBoxes().map((b) => opt(`box:${b.id}`, `${boxTitle(b)} (${whereBox(b)})`)).join("")}</optgroup>
    <optgroup label="Loose in a place (no box)">${sortedLocations().map((l) => opt(`loc:${l.id}`, l.name)).join("")}</optgroup>`;
}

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
 * onOpen(form) can wire up fields that depend on each other.
 */
function formDialog({ title, body, submit = "Save", danger = null, onOpen = null }) {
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
    onOpen?.(dlg.querySelector("form"));
    dlg.showModal();
    dlg.querySelector("input:not([type=hidden]), select, textarea")?.focus();
  });
}

const locationOptions = (selected) =>
  `<option value="">No place set</option>` +
  sortedLocations().map((l) =>
    `<option value="${esc(l.id)}" ${l.id === selected ? "selected" : ""}>${esc(l.name)}</option>`).join("");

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
      <label>Owner of everything in it
        <select name="owner">${ownerOptions()}</select></label>
      <p class="hint">Write <strong>${code}</strong> on the box, or print a QR label later.</p>`,
  });
  if (action !== "ok") return;
  const id = db.addBox({ label: data.label, locationId: data.locationId, owner: data.owner });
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
      <label>Where <select name="spot">${spotOptions(itemSpot(item))}</select></label>
      <label>Owner <select name="owner">${ownerOptions(item.owner || db.itemOwner(item))}</select></label>
      <p class="hint" data-owner-hint></p>`,
    onOpen(form) {
      // An owned box decides the owner of what's in it, so the choice is locked
      // while "Where" points at one, and comes back when it points elsewhere.
      const { spot, owner } = form.elements;
      let choice = owner.value;
      const refresh = () => {
        const by = db.owningBox(db.spotFields(spot.value).boxId);
        owner.disabled = !!by;
        owner.value = by ? by.owner : choice;
        $("[data-owner-hint]", form).textContent = by ? `Set by ${boxTitle(by)}, which covers everything in it.` : "";
      };
      owner.addEventListener("change", () => { choice = owner.value; });
      spot.addEventListener("change", refresh);
      refresh();
    },
  });
  if (action === "delete") {
    db.deleteItem(item.id);
    toast(`Deleted ${item.name}`);
  } else if (action === "ok") {
    db.updateItem(item.id, {
      name: data.name.trim(), qty: Number(data.qty) || 1, fragile: data.fragile === "on",
      notes: data.notes.trim(), ...db.spotFields(data.spot),
      // Missing when locked by an owned box: leave the item's own owner as it was.
      ...("owner" in data ? { owner: data.owner || null } : {}),
    });
    if (data.spot !== itemSpot(item)) toast(`Moved to ${spotName(data.spot)}`);
  }
}

// ---------------- screens ----------------

// Remembered across screens so "back" from a box keeps your search and filter.
let searchText = "";
let ownerFilter = ""; // "" = everyone, one of db.OWNERS, or NO_OWNER
const NO_OWNER = "none";
const ownerMatches = (owner) => !ownerFilter || (owner || NO_OWNER) === ownerFilter;

const screens = {};

screens.home = {
  mount() {
    view.innerHTML = `
      <div class="searchbar">
        <input id="q" type="search" placeholder="Find an item or box…" autocomplete="off"
          enterkeyhint="search" value="${esc(searchText)}" aria-label="Search">
      </div>
      <div class="chips" id="ownerFilter" role="group" aria-label="Filter by owner">
        ${[["", "Everyone"], ...db.OWNERS.map((o) => [o, o]), [NO_OWNER, "No owner"]].map(([value, text]) =>
          `<button type="button" class="chip" data-owner="${esc(value)}" aria-pressed="${value === ownerFilter}">${esc(text)}</button>`).join("")}
      </div>
      <div class="toolbar">
        <button id="newBox" class="primary">+ New box</button>
      </div>
      <div id="results"></div>`;
    $("#q").addEventListener("input", (e) => { searchText = e.target.value; this.update(); });
    $("#ownerFilter").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-owner]");
      if (!chip) return;
      ownerFilter = chip.dataset.owner;
      document.querySelectorAll("#ownerFilter .chip").forEach((c) => c.setAttribute("aria-pressed", c === chip));
      this.update();
    });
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
    out.innerHTML = q || ownerFilter ? renderSearch(q) : renderBoxList();
  },
};

function renderBoxList() {
  const boxes = sortedBoxes();
  const loose = new Map();
  for (const i of store.items.values()) {
    if (!i.boxId && store.locations.has(i.locationId)) loose.set(i.locationId, (loose.get(i.locationId) || 0) + 1);
  }
  if (!boxes.length && !loose.size) {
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
  const order = [...sortedLocations().map((l) => l.id), ""].filter((k) => groups.has(k) || loose.has(k));
  return order.map((key) => `
    <section class="group">
      <h2>${key ? `<a href="#/place/${esc(key)}">${esc(locationName(key))}</a>` : "No place set"}
        <span class="muted">(${plural((groups.get(key) || []).length, "box", "boxes")})</span></h2>
      <ul class="list">
        ${loose.has(key) ? `<li><a class="row" href="#/place/${esc(key)}">
            <span class="code loose">📍</span>
            <span class="grow">Not in a box</span>
            <span class="muted">${plural(loose.get(key), "item")}</span>
          </a></li>` : ""}
        ${(groups.get(key) || []).map((b) => `
          <li><a class="row" href="#/box/${esc(b.id)}">
            <span class="code">${esc(b.code)}</span>
            <span class="grow">${esc(b.label || "Untitled box")}${fullBadge(b)}${ownerBadge(db.boxOwner(b))}${b.parentBoxId ? `<span class="where">${esc(whereBox(b))}</span>` : ""}</span>
            <span class="muted">${plural(counts.get(b.id) || 0, "item")}</span>
          </a></li>`).join("")}
      </ul>
    </section>`).join("");
}

function renderSearch(q) {
  // Every word you type must appear somewhere (item name, notes, box code or
  // box label), so "red lights" finds "Lights, red (outdoor)". With only an
  // owner picked and nothing typed, this lists everything that owner has.
  const words = q.split(/\s+/).filter(Boolean);
  const matches = (text) => words.every((w) => text.includes(w));

  const boxHits = sortedBoxes().filter((b) => ownerMatches(db.boxOwner(b)) &&
    matches(`${b.code} ${b.label} ${b.notes}`.toLowerCase()));
  const itemHits = [...store.items.values()].filter((i) => {
    if (!ownerMatches(db.itemOwner(i))) return false;
    const b = store.boxes.get(i.boxId);
    return matches(`${i.name} ${i.notes} ${b?.code ?? ""} ${b?.label ?? ""} ${i.boxId ? "" : locationName(i.locationId)}`.toLowerCase());
  }).sort(byName);

  if (!boxHits.length && !itemHits.length) {
    return `<div class="empty"><p>${[
      q ? `Nothing matches “${esc(q)}”` : "Nothing here",
      ownerFilter === NO_OWNER ? " without an owner" : ownerFilter ? ` with the owner set to ${esc(ownerFilter)}` : "",
    ].join("")}.</p></div>`;
  }
  let html = "";
  if (itemHits.length) {
    html += `<section class="group"><h2>Items <span class="muted">(${itemHits.length})</span></h2><ul class="list">
      ${itemHits.slice(0, 200).map((i) => {
        const b = store.boxes.get(i.boxId);
        return `<li><a class="row" href="${esc(itemLink(i))}">
          <span class="grow"><strong>${esc(i.name)}</strong>${i.qty > 1 ? ` <span class="muted">×${esc(i.qty)}</span>` : ""}${fragileBadge(i)}${ownerBadge(db.itemOwner(i))}
            <span class="where place">${esc(itemWhere(i))}</span>
          </span>
          ${i.boxId ? `<span class="code">${esc(b?.code ?? "?")}</span>` : `<span class="code loose">📍</span>`}
        </a></li>`;
      }).join("")}
    </ul>${itemHits.length > 200 ? `<p class="hint">Showing the first 200. Type more to narrow it down.</p>` : ""}</section>`;
  }
  if (boxHits.length) {
    html += `<section class="group"><h2>Boxes <span class="muted">(${boxHits.length})</span></h2><ul class="list">
      ${boxHits.map((b) => `<li><a class="row" href="#/box/${esc(b.id)}">
        <span class="code">${esc(b.code)}</span>
        <span class="grow">${esc(b.label || "Untitled box")}${fullBadge(b)}${ownerBadge(db.boxOwner(b))}${placeIdOf(b) || b.parentBoxId ? `<span class="where place">${esc(whereBox(b))}</span>` : ""}</span>
      </a></li>`).join("")}
    </ul></section>`;
  }
  return html;
}

/**
 * One screen for both a box (#/box/<id>) and a place (#/place/<id>): a header,
 * an add-item row, the boxes inside, and the items. A place's items are the
 * loose ones that aren't in any box.
 */
function containerScreen(kind) {
  return {
    mount(id) {
      this.id = id;
      this.spot = `${kind === "box" ? "box" : "loc"}:${id}`;
      this.selecting = false;
      this.selected = new Set();
      view.innerHTML = `
        <div id="boxHead"></div>
        <form id="addItem" class="add-row" autocomplete="off">
          <input name="name" placeholder="${kind === "box" ? "Add an item…" : "Add an item stored here without a box…"}" required maxlength="200" enterkeyhint="done" aria-label="Item name">
          <input name="qty" type="number" min="1" value="1" inputmode="numeric" aria-label="How many" class="qty">
          <label class="fragile-toggle"><input type="checkbox" name="fragile"> Fragile</label>
          <select name="owner" class="owner-pick" aria-label="Owner">${ownerOptions("", "No owner")}</select>
          <button class="primary">Add</button>
        </form>
        <div id="boxItems"></div>`;
      $("#addItem").addEventListener("submit", (e) => {
        e.preventDefault();
        const f = e.target;
        if (!f.name.value.trim()) return;
        db.addItem({ name: f.name.value, qty: f.qty.value, fragile: f.fragile.checked,
          owner: this.ownedBy() ? null : f.owner.value, ...db.spotFields(this.spot) });
        // Keep the keyboard up so you can type the next thing you pack. The owner
        // stays picked too, since a run of items often belongs to one person.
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
    thing() {
      return kind === "box" ? store.boxes.get(this.id) : store.locations.get(this.id);
    },
    /** The box that decides the owner of everything on this screen, if any. */
    ownedBy() {
      return kind === "box" ? db.owningBox(this.id) : null;
    },
    update() {
      const thing = this.thing();
      if (!thing) {
        $("#boxHead").innerHTML = store.loaded.boxes && store.loaded.locations
          ? `<div class="empty"><p>This ${kind === "box" ? "box" : "place"} doesn't exist anymore.</p><p><a href="#/">Back to boxes</a></p></div>`
          : `<p class="muted">Loading…</p>`;
        $("#addItem").hidden = true;
        $("#boxItems").innerHTML = "";
        return;
      }
      $("#addItem").hidden = false;
      const ownedBy = this.ownedBy();
      $("#addItem .owner-pick").hidden = !!ownedBy;
      const items = kind === "box" ? itemsIn(this.id) : looseItemsAt(this.id);
      // Drop selections for items that were moved or deleted meanwhile.
      for (const sid of this.selected) if (!items.some((i) => i.id === sid)) this.selected.delete(sid);

      $("#boxHead").innerHTML = kind === "box" ? boxHeader(thing) : placeHeader(thing);

      const kids = kind === "box"
        ? childBoxes(this.id)
        : sortedBoxes().filter((b) => !b.parentBoxId && b.locationId === this.id);
      const kidsHtml = kids.length ? `
        <h2>${kind === "box" ? "Boxes inside this one" : `${plural(kids.length, "box", "boxes")} here`}</h2>
        <ul class="list nested">${kids.map((b) => `<li><a class="row" href="#/box/${esc(b.id)}">
          <span class="code">${esc(b.code)}</span><span class="grow">${esc(b.label || "Untitled box")}${fullBadge(b)}${ownerBadge(db.boxOwner(b))}</span>
          <span class="muted">${plural(itemsIn(b.id).length, "item")}</span></a></li>`).join("")}</ul>` : "";
      const itemsLabel = kind === "box" ? "item" : "item not in a box";
      if (!items.length) {
        $("#boxItems").innerHTML = kidsHtml + `<div class="empty"><p>${kind === "box"
          ? "No loose items. Type above to add what's inside."
          : "No items stored here outside a box. Type above to add one (furniture, a ladder…)."}</p></div>`;
        return;
      }
      $("#boxItems").innerHTML = kidsHtml + `
        <div class="list-head">
          <h2>${plural(items.length, itemsLabel, kind === "box" ? "items" : "items not in a box")}</h2>
          ${this.selecting
            ? `<span><button data-act="moveSelected" class="primary" ${this.selected.size ? "" : "disabled"}>Move ${this.selected.size || ""} to…</button>
               ${ownedBy ? "" : `<button data-act="ownSelected" class="secondary" ${this.selected.size ? "" : "disabled"}>Set owner…</button>`}
               <button data-act="cancelSelect" class="secondary">Done</button></span>`
            : `<button data-act="startSelect" class="link">Select several…</button>`}
        </div>
        <ul class="list">
          ${items.map((i) => `
            <li><div class="row ${this.selecting ? "" : "tappable"}" data-item="${esc(i.id)}">
              ${this.selecting ? `<input type="checkbox" data-check="${esc(i.id)}" ${this.selected.has(i.id) ? "checked" : ""} aria-label="Select ${esc(i.name)}">` : ""}
              <span class="grow">${esc(i.name)}${fragileBadge(i)}${ownedBy ? "" : ownerBadge(i.owner)}${i.notes ? `<span class="where">${esc(i.notes)}</span>` : ""}</span>
              ${i.qty > 1 ? `<span class="muted">×${esc(i.qty)}</span>` : ""}
            </div></li>`).join("")}
        </ul>`;
    },
    async click(e) {
      const thing = this.thing();
      if (!thing) return;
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
      if (act === "ownSelected") await this.ownSelected();
      if (act === "moveBox") await moveBoxDialog(thing);
      if (act === "editBox") await editBoxDialog(thing);
      if (act === "editPlace") await editPlaceDialog(thing);
      if (act === "newBoxHere") await newBoxDialog(this.id);
    },
    async ownSelected() {
      const n = this.selected.size;
      const { action, data } = await formDialog({
        title: `Set owner of ${plural(n, "item")}`,
        body: `<label>Owner <select name="owner">${ownerOptions()}</select></label>`,
      });
      if (action !== "ok") return;
      db.setItemsOwner([...this.selected], data.owner);
      toast(data.owner ? `${plural(n, "item")} set to ${data.owner}` : `Owner cleared on ${plural(n, "item")}`);
      this.selecting = false;
      this.selected.clear();
      this.update();
    },
    async moveSelected() {
      const n = this.selected.size;
      const { action, data } = await formDialog({
        title: `Move ${plural(n, "item")}`,
        submit: "Move",
        body: `<label>To <select name="spot">${spotOptions("", this.spot)}</select></label>`,
      });
      if (action !== "ok" || !data.spot || data.spot === this.spot) return;
      db.moveItems([...this.selected], data.spot);
      toast(`Moved to ${spotName(data.spot)}`);
      this.selecting = false;
      this.selected.clear();
      this.update();
    },
  };
}

function boxHeader(box) {
  const by = db.owningBox(box.id);
  return `
    <a href="#/" class="back">‹ All boxes</a>
    <div class="box-head">
      <div class="code big">${esc(box.code)}</div>
      <div class="grow">
        <h1>${esc(box.label || "Untitled box")}${fullBadge(box)}</h1>
        <div class="place">📍 ${box.parentBoxId && store.boxes.has(box.parentBoxId)
          ? `Inside <a href="#/box/${esc(box.parentBoxId)}">${esc(boxTitle(store.boxes.get(box.parentBoxId)))}</a> · ${esc(locationName(placeIdOf(box)))}`
          : box.locationId && store.locations.has(box.locationId)
            ? `<a href="#/place/${esc(box.locationId)}">${esc(locationName(box.locationId))}</a>`
            : "No place set"}</div>
        ${by ? `<div class="muted">Everything in here: <strong>${esc(by.owner)}</strong>${by.id === box.id ? "" : ` (set by ${esc(boxTitle(by))})`}</div>` : ""}
        ${box.notes ? `<p class="muted">${esc(box.notes)}</p>` : ""}
      </div>
    </div>
    <div class="toolbar">
      <button data-act="moveBox" class="secondary">Move box</button>
      <button data-act="editBox" class="secondary">Edit</button>
      <a href="#/labels/${esc(box.id)}" class="button secondary">Print label</a>
    </div>`;
}

function placeHeader(loc) {
  return `
    <a href="#/locations" class="back">‹ All places</a>
    <div class="box-head">
      <div class="code big loose">📍</div>
      <div class="grow"><h1>${esc(loc.name)}</h1></div>
    </div>
    <div class="toolbar">
      <button data-act="newBoxHere" class="secondary">+ New box here</button>
      <button data-act="editPlace" class="secondary">Rename</button>
    </div>`;
}

screens.box = containerScreen("box");
screens.place = containerScreen("place");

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
  const outer = box.parentBoxId ? db.owningBox(box.parentBoxId) : null; // an outer box's owner wins
  const { action, data } = await formDialog({
    title: `Edit ${box.code}`,
    danger: empty ? "Delete box" : null,
    body: `
      <label>Box code <input name="code" required maxlength="12" value="${esc(box.code)}"></label>
      <label>What's in it <input name="label" maxlength="80" value="${esc(box.label)}"></label>
      <label class="check"><input type="checkbox" name="full" ${box.full ? "checked" : ""}> This box is full</label>
      <label>Owner <select name="owner" ${outer ? "disabled" : ""}>${ownerOptions(outer?.owner || box.owner)}</select></label>
      <p class="hint">${outer ? `Set by ${esc(boxTitle(outer))}, which covers everything in it.`
        : "Covers everything in this box, even items marked with a different owner."}</p>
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
      ...("owner" in data ? { owner: data.owner || null } : {}),
    });
  }
}

screens.locations = {
  mount() {
    view.innerHTML = `
      <h1>Places</h1>
      <p class="muted">Where things live: garage, attic, storage unit, closet shelf… Tap a place to see its boxes and anything stored there without a box.</p>
      <div class="toolbar"><button id="newLoc" class="primary">+ New place</button></div>
      <div id="locList"></div>
      <h2 class="backup-head">Backup</h2>
      <p class="muted">Save a copy of the whole inventory as a file. The file is readable by anyone who opens it, so keep it somewhere private.</p>
      <div class="toolbar">
        <button id="backup" class="secondary">Download backup</button>
        <a class="button link" href="#/import">Restore or import from a file</a>
      </div>`;
    $("#newLoc").addEventListener("click", newLocationDialog);
    $("#backup").addEventListener("click", downloadBackup);
    this.update();
  },
  update() {
    const el = $("#locList");
    if (!el) return;
    const locs = sortedLocations();
    const boxCount = new Map();
    for (const b of store.boxes.values()) {
      const pid = placeIdOf(b);
      boxCount.set(pid, (boxCount.get(pid) || 0) + 1);
    }
    el.innerHTML = locs.length
      ? `<ul class="list">${locs.map((l) => {
          const loose = looseItemsAt(l.id).length;
          return `<li><a class="row" href="#/place/${esc(l.id)}">
            <span class="grow">${esc(l.name)}</span>
            <span class="muted">${plural(boxCount.get(l.id) || 0, "box", "boxes")}${loose ? ` · ${plural(loose, "loose item")}` : ""}</span>
          </a></li>`;
        }).join("")}</ul>`
      : `<div class="empty"><p>No places yet.</p></div>`;
  },
};

async function downloadBackup(e) {
  if (!navigator.onLine) return toast("Backing up needs an internet connection.");
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const backup = await db.makeBackup();
    const day = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
    const file = new File([JSON.stringify(backup, null, 1)], `storage-backup-${day}.json`, { type: "application/json" });
    if (await saveFile(file)) {
      toast(`Backup made: ${plural(backup.boxes.length, "box", "boxes")}, ${plural(backup.items.length, "item")}.`);
    }
  } catch (err) {
    console.error(err);
    toast("No backup made: " + (err.message || err));
  } finally {
    btn.disabled = false;
  }
}

/** Hand a file to the user. Returns false if they backed out. */
async function saveFile(file) {
  // Home-screen apps on iPhone/iPad handle downloads poorly, so use the share
  // sheet there ("Save to Files"). Everywhere else, a normal download.
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (isIOS && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return true;
    } catch (err) {
      if (err.name === "AbortError") return false;
      console.warn("Share failed, downloading instead", err);
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

async function editPlaceDialog(loc) {
  const used = [...store.boxes.values()].some((b) => b.locationId === loc.id) || looseItemsAt(loc.id).length > 0;
  const { action, data } = await formDialog({
    title: "Edit place",
    danger: used ? null : "Delete",
    body: `<label>Name <input name="name" required maxlength="80" value="${esc(loc.name)}"></label>
      ${used ? `<p class="hint">Things are stored here, so it can't be deleted. Move them first.</p>` : ""}`,
  });
  if (action === "delete" && !used) {
    db.deleteLocation(loc.id);
    location.hash = "#/locations";
  }
  if (action === "ok" && data.name.trim()) db.renameLocation(loc.id, data.name);
}

screens.import = {
  mount() {
    view.innerHTML = `
      <a href="#/locations" class="back">‹ Places</a>
      <h1>Restore or import</h1>
      <p class="muted">Choose a backup to bring back things that were deleted since it was made. You pick what comes back,
      and everything still in the app stays as it is. This also reads the import file from your old spreadsheets.</p>
      <label>Backup or import file <input type="file" id="impFile" accept=".json,application/json"></label>
      <div id="impPreview"></div>
      <div class="toolbar"><button id="impGo" class="primary" disabled>Import</button></div>
      <p id="impStatus" role="status"></p>`;
    $("#impFile").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      this.data = null;
      $("#impGo").disabled = true;
      $("#impStatus").textContent = "";
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (db.isBackup(parsed)) return await this.previewBackup(parsed);
        $("#impGo").textContent = "Import";
        this.data = parsed;
        if (this.data.format !== "box-tracker-import") throw new Error();
        const d = this.data;
        $("#impPreview").innerHTML = `<p>This file has <strong>${plural(d.locations?.length || 0, "place")}</strong>,
          <strong>${plural(d.boxes?.length || 0, "box", "boxes")}</strong> and
          <strong>${plural(d.items?.length || 0, "item")}</strong>.</p>`;
        $("#impGo").disabled = false;
      } catch {
        this.data = null;
        $("#impPreview").innerHTML = `<p class="error">That doesn't look like a Box Tracker backup or import file.</p>`;
      }
    });
    $("#impGo").addEventListener("click", async () => {
      if (!navigator.onLine) return toast("This needs an internet connection.");
      if (db.isBackup(this.data)) return this.restore();
      const btn = $("#impGo");
      btn.disabled = true;
      $("#impStatus").textContent = "Importing…";
      try {
        const r = await db.importData(this.data, (done, total) => {
          $("#impStatus").textContent = `Importing… ${done} of ${total}`;
        });
        $("#impStatus").innerHTML = `<strong>Done.</strong> Added ${r.created}, skipped ${r.skipped} already there.
          ${r.renumbered.length ? `<br>Some codes were taken, so: ${esc(r.renumbered.join(", "))}.` : ""}
          <br><a href="#/">See your boxes</a>`;
      } catch (err) {
        console.error(err);
        $("#impStatus").innerHTML = `<span class="error">Import failed: ${esc(err.message)}. Nothing is lost; you can try again.</span>`;
        btn.disabled = false;
      }
    });
  },
  /** List what's in the backup but gone from the app, with a tick box for each. */
  async previewBackup(backup) {
    const box = $("#impPreview");
    $("#impGo").textContent = "Restore";
    box.innerHTML = `<p>Comparing with what's in the app…</p>`;
    let missing;
    try {
      missing = await db.findMissing(backup);
    } catch (err) {
      console.error(err);
      box.innerHTML = `<p class="error">Couldn't check this backup: ${esc(err.message)}</p>`;
      return;
    }
    if (!box.isConnected) return; // left the screen while it was checking
    const total = missing.locations.length + missing.boxes.length + missing.items.length;
    const made = new Date(backup.exportedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    if (!total) {
      box.innerHTML = `<p>Backup from ${esc(made)}. Nothing is missing: everything in it is still in the app.</p>`;
      return;
    }
    const boxesById = new Map(backup.boxes.map((b) => [b.id, b]));
    const placesById = new Map(backup.locations.map((l) => [l.id, l]));
    const wasIn = (r) => {
      const b = boxesById.get(r.boxId || r.parentBoxId);
      return b ? boxTitle(b) : placesById.get(r.locationId)?.name || "";
    };
    const group = (title, recs, name) => recs.length ? `<h2>${title}</h2><ul class="list checklist">${recs.map((r) => `
      <li><label class="row"><input type="checkbox" data-restore="${esc(r.id)}" checked>
        <span class="grow">${esc(name(r))}</span><span class="muted">${esc(wasIn(r))}</span></label></li>`).join("")}</ul>` : "";
    box.innerHTML = `<p>Backup from ${esc(made)}. <strong>${total}</strong> in it ${total === 1 ? "is" : "are"} no longer in the app.
        Untick anything you deleted on purpose.</p>
      <div class="toolbar"><button type="button" class="secondary" data-tick="1">Tick all</button>
        <button type="button" class="secondary" data-tick="">Untick all</button></div>
      ${group("Places", missing.locations, (l) => l.name)}
      ${group("Boxes", missing.boxes, boxTitle)}
      ${group("Items", missing.items, (i) => i.name)}
      <p class="hint">If an item's box or place is gone too, it comes back with the item.</p>`;
    const ticks = [...box.querySelectorAll("[data-restore]")];
    const refresh = () => { $("#impGo").disabled = !ticks.some((t) => t.checked); };
    ticks.forEach((t) => t.addEventListener("change", refresh));
    box.querySelectorAll("[data-tick]").forEach((b) => b.addEventListener("click", () => {
      ticks.forEach((t) => { t.checked = !!b.dataset.tick; });
      refresh();
    }));
    this.data = backup;
    refresh();
  },
  async restore() {
    const btn = $("#impGo");
    const ids = new Set([...document.querySelectorAll("[data-restore]:checked")].map((t) => t.dataset.restore));
    btn.disabled = true;
    $("#impStatus").textContent = "Restoring…";
    try {
      const r = await db.restoreBackup(this.data, ids);
      if (!btn.isConnected) return toast(`Restored ${r.restored}.`);
      $("#impPreview").innerHTML = "";
      $("#impStatus").innerHTML = `<strong>Done.</strong> Restored ${r.restored}.
        ${r.renumbered.length ? `<br>Some codes had been reused, so: ${esc(r.renumbered.join("; "))}.` : ""}
        <br><a href="#/">See your boxes</a>`;
    } catch (err) {
      console.error(err);
      if (!btn.isConnected) return toast("Restore failed: " + err.message);
      $("#impStatus").innerHTML = `<span class="error">Restore failed: ${esc(err.message)}. You can try again.</span>`;
      btn.disabled = false;
    }
  },
  update() {},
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
    : name === "place" && arg ? screens.place
    : name === "locations" || name === "place" ? screens.locations
    : name === "labels" ? screens.labels
    : name === "import" ? screens.import
    : screens.home;
  current?.unmount?.();
  current = screen;
  screen.mount(arg ? decodeURIComponent(arg) : undefined);
  document.querySelectorAll("[data-nav]").forEach((a) =>
    a.classList.toggle("active", a.dataset.nav === ({ "": "home", box: "home", place: "locations", import: "locations" }[name] ?? name)));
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
