/* global L */
import { get, send } from "./api.js";
import { Editor } from "./editor.js";
import { openImport } from "./importer.js";
import { downloadTiles, offlineSupported, tilesFor } from "./offline.js";
import { renderRain } from "./rain.js";
import { renderPasture, renderPaddockPasture, trendWord } from "./pasture.js";
import { openGateFinder } from "./gatefinder.js";
import { openTidy } from "./tidy.js";
import { loadOptiweigh } from "./optiweighui.js";
import { openRuminati } from "./ruminati.js";
import { openOwnerUpdates } from "./ownerreports.js";
import { openRegister } from "./register.js";
import { openMovements } from "./movements.js";
import { conditionText, loadText } from "./capacity.js";
import { openNlisCheck } from "./nlischeck.js";
import { openUsers } from "./users.js";
import { forgetRotation, getPlan, openPlan, renderRotation } from "./plan.js";
import { PlanLayer, colourOf, planMobs, shortName } from "./planlayer.js";
import { CiboLayer, ciboControls } from "./cibolayer.js";
import { loadNotes, notesSectionHtml } from "./notes.js";
import { loadPlantings, plantingsSectionHtml } from "./plantings.js";
import { feedCheckSectionHtml, loadFeedChecks } from "./feedcheck.js";
import { camerasSectionHtml, loadCameras } from "./cameras.js";
import { flush as sendWaiting, list as outboxList, onChange as onOutboxChange, remove as dropWaiting, startSending, syncState } from "./outbox.js";
import { MobLayer } from "./moblayer.js";
import { loadMobAnimals, renderAnimal, renderAnimalResults, renderAnimalsTab } from "./animalui.js";
import { bindMobPage, gatePanelHtml, loadGatePanel, mobPageHtml, openMoveDialog, unaccountedText } from "./stockui.js";
import { escapeHtml, FarmMap, featureAt, kindColour, localGet, localSet, PASTURE_BINS, pastureColour } from "./map.js";

const $ = (sel, root = document) => root.querySelector(sel);

const state = {
  meta: null,
  features: [],
  byId: new Map(),
  selectedId: null,
  tab: localGet("tab") || "rotation",
  sort: { key: "name", dir: 1 },
  /** null when idle; otherwise what the map is being used for. */
  mode: null,
  offlineRun: null,
  /** Current mobs, and stock per paddock id, from the server. */
  mobs: [],
  stock: new Map(),
  selectedMobId: null,
  /** Rest and use per paddock id, and when the stock records begin. */
  grazing: new Map(),
  recordsBegin: null,
  /** The latest pasture reading per paddock id: Cibo PastureKey, or the app's satellite estimate where newer. */
  pasture: new Map(),
  gates: [],
  /** An individual animal open in the panel, if any. */
  selectedAnimalId: null,
};

let farm, editor, mobLayer;

/** What the stock screens need from here; see stockui.js. */
const ctx = {
  state,
  get canEdit() { return canEdit(); },
  get dialog() { return $("#dialog"); },
  toast: (...a) => toast(...a),
  select: (...a) => select(...a),
  selectMob: (...a) => selectMob(...a),
  selectAnimal: (id) => selectAnimal(id),
  backToMobs: () => { state.selectedMobId = null; state.selectedAnimalId = null; state.tab = state.tab === "animals" ? "animals" : "mobs"; render(); },
  startImport: (kind, mobId) => startImport(kind, mobId),
  /** After anything is recorded: reload stock, redraw the map's mobs and gates, re-render. */
  refresh: async () => { forgetRotation(); await loadStock(); render(); drawPlanLayer(); },
  get map() { return farm.map; },
  /** After paddock boundaries change on the server: reload them and re-render. */
  reloadMap: async () => { await loadFeatures(); render(); },
};

/* --------------------------------- format ---------------------------------- */

const nf1 = new Intl.NumberFormat("en-AU", { maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat("en-AU", { maximumFractionDigits: 0 });
const ha = (v) => (v == null ? "—" : `${v >= 100 ? nf0.format(v) : nf1.format(v)} ha`);
const km = (m) => (m == null ? "—" : m >= 1000 ? `${nf1.format(m / 1000)} km` : `${nf0.format(m)} m`);
const when = (ts) => new Date(ts).toLocaleString("en-AU", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

const kindDef = (id) => state.meta.kinds.find((k) => k.id === id);
const isGate = (f) => (f.properties.subtype || "").toLowerCase() === "gate";
const kindLabel = (id) => kindDef(id)?.label || id;
const canEdit = () => state.meta.canEdit;

/** Grazable area if one was set, otherwise the mapped area. */
const grazable = (f) => {
  const g = Number(f.properties.props?.grazable_ha);
  return Number.isFinite(g) && g > 0 ? g : f.properties.area_ha;
};

/* ---------------------------------- toast ---------------------------------- */

let toastTimer;
function toast(message, { error = false, action = null, ms = 4500 } = {}) {
  const el = $("#toast");
  el.className = `toast${error ? " err" : ""}`;
  el.innerHTML = `<span>${escapeHtml(message)}</span>${action ? `<button>${escapeHtml(action.label)}</button>` : ""}`;
  el.hidden = false;
  if (action) el.querySelector("button").onclick = () => { el.hidden = true; action.run(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? ms * 2 : ms);
}

/* ---------------------------------- data ----------------------------------- */

async function loadFeatures() {
  const fc = await get("/api/features");
  setFeatures(fc.features);
}

async function loadStock() {
  try {
    const [mobs, stock, grazing, gates, pasture] = await Promise.all([
      get("/api/mobs"), get("/api/stock"), get("/api/grazing"), get("/api/gates"),
      get("/api/pasture/latest").catch(() => []),
    ]);
    state.pasture = new Map(pasture.map((p) => [p.feature_id, p]));
    paintPasture();
    state.mobs = mobs;
    state.stock = new Map(stock.map((s) => [s.paddock_id, s]));
    state.grazing = new Map(grazing.paddocks.map((g) => [g.paddock_id, g]));
    state.recordsBegin = grazing.records_begin;
    state.gates = gates;
    await showWaiting();
    drawStock();
  } catch {
    // The map is still worth showing without the stock on it.
  }
}

/**
 * Changes still waiting on the phone, shown as if made: a mob moved out of
 * signal shows in its new paddock, with its head after deaths or a recount,
 * and a gate opened or shut shows that way — each marked as not sent yet.
 */
async function showWaiting() {
  const waiting = (await outboxList()).filter((i) => i.status === "waiting" && i.method === "POST");
  for (const w of waiting) {
    const b = w.body || {};
    let mt;
    if (w.path === "/api/actions/move") {
      for (const id of b.mob_ids || []) {
        const mob = state.mobs.find((x) => x.id === Number(id));
        if (!mob) continue;
        mob.paddock_ids = Array.isArray(b.to) ? b.to.map(Number) : [];
        mob.paddocks = mob.paddock_ids.map((pid) => ({ id: pid, name: state.byId.get(pid)?.properties.name ?? `#${pid}` }));
        mob.in_paddock_since = b.date || mob.in_paddock_since;
        mob.waiting = true;
      }
    } else if ((mt = /^\/api\/mobs\/(\d+)\/(deaths|recount|draft)$/.exec(w.path))) {
      const mob = state.mobs.find((x) => x.id === Number(mt[1]));
      if (!mob) continue;
      const n = Number(b.head) || 0;
      mob.head = mt[2] === "recount" ? n : Math.max(0, mob.head - n);
      mob.waiting = true;
    } else if ((mt = /^\/api\/gates\/(\d+)$/.exec(w.path))) {
      const g = state.gates.find((x) => x.id === Number(mt[1]));
      if (g) { g.state = b.state; g.waiting = true; }
    }
  }
}

/** The pasture colouring on the map, when it's switched on in Layers. */
function paintPasture() {
  const on = localGet("pastureLayer") === "1" && state.pasture.size > 0;
  farm.setPasture(on ? new Map([...state.pasture].map(([id, p]) => [id, pastureColour(p.tsdm)])) : null);
}

const mobById = (id) => state.mobs.find((m) => m.id === id);
const ownHead = (mobs) => mobs.filter((m) => !m.owner).reduce((s, m) => s + m.head, 0);
const agistHead = (mobs) => mobs.filter((m) => m.owner).reduce((s, m) => s + m.head, 0);
const kg = (v) => (v == null ? "—" : `${nf0.format(v)} kg`);
const day = (d) => d ? new Date(`${d}T00:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" }) : "—";
const shortDay = (d) => d ? new Date(`${d}T00:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "short" }) : "now";

/**
 * Days a paddock has been rested, for sorting and the list. In use sorts
 * first as -1; never grazed since records began sorts last, as the longest rest.
 */
function restOf(id) {
  const g = state.grazing.get(id);
  if (!g) return state.recordsBegin ? Number.MAX_SAFE_INTEGER : null;
  return g.occupied ? -1 : g.rest_days;
}
/** Days stock have been in a paddock that's in use now, or null. */
function grazedOf(id) {
  const g = state.grazing.get(id);
  return g?.occupied ? g.grazed_days ?? null : null;
}
function grazedLabel(id) {
  const g = state.grazing.get(id);
  const d = grazedOf(id);
  if (d === null) return "";
  return `<span class="inuse" title="Stock in since ${day(g.grazed_since)}">${d} d</span>`;
}
function restLabel(id) {
  const r = restOf(id);
  if (r === null) return "";
  if (r === -1) return "";
  if (r === Number.MAX_SAFE_INTEGER) return `<span class="muted" title="Not grazed since records began, ${day(state.recordsBegin)}">none recorded</span>`;
  return `${r} d`;
}

/**
 * "Management only" areas (like AgriWebb's "lost boys and girls") aren't real
 * paddocks: they're kept for the names in old history but left off the map,
 * the paddock list and the move menus unless Layers → Show management-only
 * areas is ticked.
 */
const isMgmtOnly = (f) => f.properties.kind === "paddock" && f.properties.subtype === "management only";
let allFeatures = [];
function setFeatures(features) {
  allFeatures = features;
  const showMgmt = localGet("showMgmt") === "1";
  features = showMgmt ? features : features.filter((f) => !isMgmtOnly(f));
  state.features = features;
  // Every feature for names (history mentions hidden ones too).
  state.byId = new Map(allFeatures.map((f) => [f.id, f]));
  if (state.selectedId !== null && !state.byId.has(state.selectedId)) state.selectedId = null;
  farm.setFeatures(features);
  drawStock();
  refreshSearch();
  drawPlanLayer();
}

/**
 * Which paddocks are open into which. Two things join paddocks: a gate
 * recorded as open, and a mob whose access covers several paddocks — the
 * second catches groups whose gates have not been recorded yet. Returns
 * paddock id → the other paddocks in its group.
 */
function openGroups() {
  const parent = new Map();
  const root = (x) => { while (parent.has(x) && parent.get(x) !== x) x = parent.get(x); return x; };
  const join = (a, b) => { const ra = root(a), rb = root(b); if (ra !== rb) parent.set(ra, rb); };
  for (const g of state.gates) {
    if (g.state === "open" && g.paddocks.length === 2) join(g.paddocks[0], g.paddocks[1]);
  }
  for (const mob of state.mobs) {
    for (let i = 1; i < mob.paddock_ids.length; i++) join(mob.paddock_ids[0], mob.paddock_ids[i]);
  }
  const members = new Map();
  const ids = new Set([...parent.keys(), ...parent.values()]);
  for (const id of ids) {
    const r = root(id);
    if (!members.has(r)) members.set(r, []);
    members.get(r).push(id);
  }
  const out = new Map();
  for (const list of members.values()) {
    if (list.length < 2) continue;
    for (const id of list) out.set(id, list.filter((x) => x !== id));
  }
  return out;
}

/** Mob icons and gate colours, redrawn whenever the stock or the map changes. */
function drawStock() {
  if (!farm) return;
  farm.setGateStates(state.gates);
  state.openGroups = openGroups();
  farm.setOpenGroups(state.openGroups);
  mobLayer?.setMobs(state.mobs, state.features.filter((f) => f.properties.kind === "paddock"));
}

function upsert(f) {
  const i = state.features.findIndex((x) => x.id === f.id);
  if (i >= 0) state.features[i] = f;
  else state.features.push(f);
  state.byId.set(f.id, f);
  farm.replaceFeature(f);
  refreshSearch();
}

function drop(id) {
  state.features = state.features.filter((f) => f.id !== id);
  state.byId.delete(id);
  farm.removeFeature(id);
  refreshSearch();
}

/* --------------------------------- search ---------------------------------- */

function refreshSearch() {
  const names = state.features
    .filter((f) => f.properties.name)
    .map((f) => `<option value="${escapeHtml(f.properties.name)}">${escapeHtml(kindLabel(f.properties.kind))}</option>`);
  $("#searchList").innerHTML = names.join("");
}

let lastSearch = { q: "", at: 0 };

/**
 * On the Animals tab the search box looks for animals only (management tag,
 * EID or NLIS number), never a paddock: a tag like 11 or 3622 would otherwise
 * open a paddock whose name starts with it.
 */
const animalsOnly = () => state.tab === "animals";
function syncSearchBox() {
  const box = $("#search");
  if (!box) return;
  const want = animalsOnly() ? "Find an animal by management tag, EID or NLIS…" : "Find a paddock, or an animal by tag or EID…";
  if (box.placeholder !== want) box.placeholder = want;
  // No paddock names offered as you type while looking for an animal.
  if (animalsOnly()) box.removeAttribute("list"); else box.setAttribute("list", "searchList");
}

function onSearch() {
  const q = $("#search").value.trim().toLowerCase();
  if (!q) return;
  // Enter and the input's change event both land here for one search.
  if (q === lastSearch.q && Date.now() - lastSearch.at < 800) return;
  lastSearch = { q, at: Date.now() };
  if (animalsOnly()) { searchAnimals(q); return; }
  const hit = state.features.find((f) => f.properties.name.toLowerCase() === q)
    || state.features.find((f) => f.properties.name.toLowerCase().startsWith(q));
  if (hit) {
    select(hit.id, { zoom: true });
    $("#search").blur();
    return;
  }
  searchAnimals(q);
}

async function searchAnimals(q) {
  let list;
  try {
    list = await get(`/api/animals/search?q=${encodeURIComponent(q)}`);
  } catch (e) {
    toast(e.message, { error: true });
    return;
  }
  $("#search").blur();
  if (list.length === 0) { toast(`Nothing found for “${q}”`, { error: true }); return; }
  if (list.length === 1) { selectAnimal(list[0].id); return; }
  state.selectedId = null;
  state.selectedMobId = null;
  state.selectedAnimalId = null;
  openSheet(true);
  renderAnimalResults(ctx, q, list, $("#panelBody"));
}

/* -------------------------------- selection -------------------------------- */

function select(id, { zoom = false } = {}) {
  if (state.mode) return;
  state.selectedMobId = null;
  state.selectedAnimalId = null;
  state.selectedId = id;
  farm.highlight(id);
  if (id !== null && zoom) farm.zoomTo(id);
  if (id !== null) openSheet(true);
  render();
}

function openSheet(open) {
  document.querySelector(".app").classList.toggle("sheet-open", open);
  $("#grip").setAttribute("aria-expanded", String(open));
  $("#gripLabel").textContent = open ? "▼ Hide menu" : "▲ Show menu";
  // The map's size changes with the sheet on a phone.
  setTimeout(() => farm.map.invalidateSize(), 220);
}

/* ---------------------------------- modes ---------------------------------- */

function setMode(mode, text, { canSave = false } = {}) {
  state.mode = mode;
  $("#modebar").hidden = !mode;
  $("#modeText").textContent = text || "";
  $("#modeDone").hidden = !canSave;
  document.querySelectorAll("#tools button").forEach((b) => {
    b.setAttribute("aria-pressed", String(mode === "draw" && b.dataset.draw === state.drawKind));
  });
}

function endMode() {
  setMode(null);
  state.drawKind = null;
  document.querySelectorAll("#tools button").forEach((b) => b.setAttribute("aria-pressed", "false"));
}

const DRAW_HINT = {
  polygon: "Click each corner; click the first corner (or double-click) to close it.",
  line: "Click along the line; double-click the last point to finish.",
  point: "Click where it is.",
};

async function startDraw(kindId) {
  const def = kindDef(kindId);
  if (!def) return;
  if (state.mode) cancelMode();
  select(null);
  const geom = def.geoms[0];
  state.drawKind = kindId;
  setMode("draw", `New ${def.label.toLowerCase()}: ${DRAW_HINT[geom]}`);
  const result = await editor.draw(geom);
  if (!result) return; // cancelled
  setMode("new", `New ${def.label.toLowerCase()} — fill in the details to save it.`);
  renderNew(def, result.geometry);
  openSheet(true);
}

function cancelMode() {
  const wasEditing = state.mode === "reshape";
  editor.cancel();
  endMode();
  // A reshaped layer is left mid-edit by the editor; redraw it from the
  // saved feature to throw the unsaved changes away.
  if (wasEditing && state.selectedId !== null) {
    const f = state.byId.get(state.selectedId);
    if (f) farm.replaceFeature(f);
  }
  render();
}

function startReshape() {
  const f = state.byId.get(state.selectedId);
  const layer = farm.layerFor(state.selectedId);
  if (!f || !layer) return;
  const point = f.geometry.type === "Point";
  setMode(
    "reshape",
    point
      ? "Drag the point to move it."
      : "Drag corners to move them; drag a mid-point to add one; right-click or long-press a corner to remove it.",
    { canSave: true }
  );
  editor.reshape(layer);
}

async function saveReshape() {
  const f = state.byId.get(state.selectedId);
  const geometry = editor.currentGeometry();
  if (!f || !geometry) return;
  try {
    const saved = await send("PUT", `/api/features/${f.id}`, {
      ...featureBody(f), geometry, rev: f.properties.rev,
    });
    editor.finish();
    endMode();
    upsert(saved);
    farm.highlight(saved.id);
    render();
    const done = saved.properties.area_ha != null ? `Shape saved — now ${ha(saved.properties.area_ha)}` : "Shape saved";
    toast(saved.warnings ? `${done}. ${saved.warnings.join(" ")}` : done, saved.warnings ? { error: true, ms: 15000 } : {});
  } catch (e) {
    toast(e.message, { error: true });
  }
}

async function startSplit() {
  const f = state.byId.get(state.selectedId);
  if (!f) return;
  editor.cancel();
  setMode("split", `Draw the new part of ${f.properties.name || "this paddock"}. You can overshoot the boundary; only the part inside counts.`);
  const result = await editor.draw("polygon");
  if (!result) return;
  setMode("split-name", "Name the new paddock to finish the split.");
  renderSplitName(f, result.geometry);
  openSheet(true);
}

/* ---------------------------------- panel ---------------------------------- */

function render() {
  syncSearchBox();
  const body = $("#panelBody");
  if (state.mode === "new" || state.mode === "split-name") return; // their own forms are showing
  if (state.selectedAnimalId !== null) {
    renderAnimal(ctx, state.selectedAnimalId, body);
    return;
  }
  const mob = state.selectedMobId !== null ? mobById(state.selectedMobId) : null;
  if (mob) {
    body.innerHTML = mobPageHtml(ctx, mob);
    bindMobPage(ctx, mob, body);
    loadMobAnimals(ctx, mob, body.querySelector("#mobAnimals"));
    return;
  }
  const f = state.selectedId !== null ? state.byId.get(state.selectedId) : null;
  body.innerHTML = f ? featureHtml(f) : overviewHtml();
  if (f) bindFeature(f);
  else bindOverview();
}

function selectAnimal(id) {
  if (state.mode) return;
  state.selectedId = null;
  state.selectedMobId = null;
  farm.highlight(null);
  state.selectedAnimalId = id;
  openSheet(true);
  render();
}

function selectMob(id) {
  if (state.mode) return;
  state.selectedAnimalId = null;
  state.selectedId = null;
  farm.highlight(null);
  state.selectedMobId = id;
  const m = mobById(id);
  if (m && m.paddocks.length) {
    const layers = m.paddocks.map((p) => farm.layerFor(p.id)).filter(Boolean);
    if (layers.length) farm.map.fitBounds(L.featureGroup(layers).getBounds(), { padding: [40, 40], maxZoom: 15 });
  }
  openSheet(true);
  render();
}

/* overview */

function overviewHtml() {
  const paddocks = state.features.filter((f) => f.properties.kind === "paddock");
  const water = state.features.filter((f) => f.properties.kind === "water");
  const total = paddocks.reduce((s, f) => s + (grazable(f) || 0), 0);
  const own = ownHead(state.mobs);
  const agist = agistHead(state.mobs);

  const tabs = [
    ["rotation", "Rotation"], ["paddocks", "Paddocks"], ["mobs", "Mobs"], ["animals", "Animals"], ["pasture", "Pasture"], ["rain", "Rain"], ["water", "Water"], ["layers", "Layers"], ["tools", "Tools"],
  ];

  let content = "";
  if (state.features.length === 0) {
    content = `<div class="note">The map is empty. ${canEdit()
      ? "Import your AgriWebb map export from <b>Tools</b>, or start drawing paddocks with the buttons on the map."
      : "An administrator needs to import or draw the paddocks."}</div>`;
  }

  if (state.tab === "paddocks") content += paddockTable(paddocks);
  if (state.tab === "mobs") content += mobsTable();
  if (state.tab === "rotation") content += `<div id="rotationTab"><p class="muted small">Loading…</p></div>`;
  if (state.tab === "pasture") content += `<div id="pastureTab"><p class="muted small">Loading…</p></div>`;
  if (state.tab === "rain") content += `<div id="rainTab"><p class="muted small">Loading…</p></div>`;
  if (state.tab === "animals") content += `<div id="animalsTab"></div>`;
  if (state.tab === "water") content += waterTable(water);
  if (state.tab === "layers") content += layersHtml();
  if (state.tab === "tools") content += toolsHtml();

  return `
    <h2>${escapeHtml(state.meta.propertyName)}</h2>
    <div class="stats">
      <div class="stat"><b>${paddocks.length}</b><span>paddocks</span></div>
      <div class="stat"><b>${nf0.format(total)}</b><span>grazable ha</span></div>
      <div class="stat"><b>${nf0.format(own + agist)}</b><span>head${agist ? ` · ${nf0.format(agist)} agisted` : ""}</span></div>
    </div>
    <div class="tabs" role="tablist">
      ${tabs.map(([id, label]) => `<button role="tab" data-tab="${id}" aria-selected="${state.tab === id}">${label}</button>`).join("")}
    </div>
    ${content}`;
}

function paddockTable(paddocks) {
  if (paddocks.length === 0) return "";
  const { key, dir } = state.sort;
  const head = (f) => state.stock.get(f.id)?.head || 0;
  const val = (f) => key === "ha" ? grazable(f) || 0 : key === "head" ? head(f) : key === "rest" ? restOf(f.id) ?? -2
    : key === "grazed" ? grazedOf(f.id) ?? -1
    : key === "pasture" ? state.pasture.get(f.id)?.tsdm ?? -1 : key === "type" ? f.properties.subtype || "" : f.properties.name;
  const rows = [...paddocks].sort((a, b) => {
    const x = val(a), y = val(b);
    return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true })) * dir;
  });
  const arrow = (k) => (key === k ? (dir > 0 ? " ▲" : " ▼") : "");
  return `
    <table class="list">
      <thead><tr>
        <th data-sort="name">Paddock${arrow("name")}</th>
        <th data-sort="type">Use${arrow("type")}</th>
        <th data-sort="ha" class="num">Area${arrow("ha")}</th>
        <th data-sort="head" class="num">Head${arrow("head")}</th>
        ${state.grazing.size ? `<th data-sort="grazed" class="num" title="Days the stock now in it have been in">Grazed${arrow("grazed")}</th>` : ""}
        ${state.grazing.size ? `<th data-sort="rest" class="num" title="Days since last grazed">Rest${arrow("rest")}</th>` : ""}
        ${state.pasture.size ? `<th data-sort="pasture" class="num" title="Pasture, kg dry matter a hectare (${pastureSource()})">Pasture${arrow("pasture")}</th>` : ""}
      </tr></thead>
      <tbody>${rows.map((f) => `
        <tr class="row" data-id="${f.id}">
          <td>${escapeHtml(f.properties.name || "(unnamed)")}</td>
          <td class="muted">${escapeHtml(f.properties.subtype || "")}${f.properties.props?.crop ? ` · ${escapeHtml(f.properties.props.crop)}` : ""}</td>
          <td class="num">${ha(grazable(f))}</td>
          <td class="num">${head(f) || (state.stock.get(f.id)?.ae_per_ha ? '<span class="muted">shared</span>' : "")}</td>
          ${state.grazing.size ? `<td class="num">${grazedLabel(f.id)}</td>` : ""}
          ${state.grazing.size ? `<td class="num">${restLabel(f.id)}</td>` : ""}
          ${state.pasture.size ? `<td class="num">${pastureCell(f.id)}</td>` : ""}
        </tr>`).join("")}
      </tbody>
    </table>`;
}

/** Where the pasture figures in the list and on the map come from. */
function pastureSource() {
  return [...state.pasture.values()].some((v) => v.source === "sentinel-estimate") ? "satellite estimate" : "Cibo PastureKey";
}

function pastureCell(id) {
  const p = state.pasture.get(id);
  if (!p) return "";
  const t = trendWord(p.change_rate);
  return `${nf0.format(p.tsdm)}<span class="trend ${t.cls}" title="${t.word}, ${nf1.format(p.change_rate ?? 0)} kg/ha a day">${t.arrow}</span>`;
}

function waterTable(water) {
  if (water.length === 0) return `<p class="muted">No water points yet.</p>`;
  const bySub = new Map();
  for (const f of water) {
    const k = f.properties.subtype || "other";
    if (!bySub.has(k)) bySub.set(k, []);
    bySub.get(k).push(f);
  }
  const order = ["bore", "pump", "tank", "dam", "trough", "creek", "turkey nest", "other"];
  const keys = [...bySub.keys()].sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99);
  return keys.map((k) => {
    const list = bySub.get(k).sort((a, b) => a.properties.name.localeCompare(b.properties.name, "en", { numeric: true }));
    return `
      <h3><span class="swatch" data-colour="${kindColour("water", k)}"></span>${escapeHtml(k)} · ${list.length}</h3>
      <table class="list"><tbody>${list.map((f) => {
        const pad = featureAt(state.features, pointOf(f));
        return `<tr class="row" data-id="${f.id}">
          <td>${escapeHtml(f.properties.name || "(unnamed)")}</td>
          <td class="muted">${pad ? escapeHtml(pad.properties.name) : ""}</td>
        </tr>`;
      }).join("")}</tbody></table>`;
  }).join("");
}

/** A representative point for "which paddock is this in". */
function pointOf(f) {
  const g = f.geometry;
  if (g.type === "Point") return { lng: g.coordinates[0], lat: g.coordinates[1] };
  const layer = farm.layerFor(f.id);
  const c = layer?.getBounds?.().getCenter();
  return c ? { lng: c.lng, lat: c.lat } : { lng: 0, lat: 0 };
}

function layersHtml() {
  const counts = new Map();
  for (const f of state.features) counts.set(f.properties.kind, (counts.get(f.properties.kind) || 0) + 1);
  return `
    <div class="layers">
      ${state.meta.kinds.map((k) => `
        <label>
          <input type="checkbox" data-layer="${k.id}" ${farm.isKindVisible(k.id) ? "checked" : ""}>
          <span class="swatch" data-colour="${kindColour(k.id)}"></span>
          ${escapeHtml(k.label)}
          <span class="count">${counts.get(k.id) || 0}</span>
        </label>`).join("")}
    </div>
    <div class="layers gap-top">
      ${allFeatures.some(isMgmtOnly) ? `<label title="Areas like AgriWebb's lost boys and girls: not real paddocks">
        <input type="checkbox" data-mgmt ${localGet("showMgmt") === "1" ? "checked" : ""}>
        <span class="swatch" data-colour="#e24e4c"></span>
        Show management-only areas
        <span class="count">${allFeatures.filter(isMgmtOnly).length}</span>
      </label>` : ""}
      <label>
        <input type="checkbox" data-planlayer ${localGet("planLayer") === "1" ? "checked" : ""}>
        <span class="swatch" data-colour="#f58231"></span>
        Rotation plan: each mob's paddocks and where it goes next
      </label>
      <div id="planLegend">${planLegendHtml()}</div>
      <label>
        <input type="checkbox" data-cibolayer ${localGet("ciboLayer") === "1" ? "checked" : ""}>
        <span class="swatch" data-colour="#3f8f3a"></span>
        Cibo feed map: where the feed is within each paddock
      </label>
      <div id="ciboBox"></div>
      <label>
        <input type="checkbox" data-mobs ${localGet("hideMobs") === "1" ? "" : "checked"}>
        <span class="swatch" data-colour="#4FA9D6"></span>
        Mobs
        <span class="count">${state.mobs.length}</span>
      </label>
    </div>
    ${state.pasture.size ? `
      <div class="layers gap-top"><label>
        <input type="checkbox" data-pasture ${localGet("pastureLayer") === "1" ? "checked" : ""}>
        Colour paddocks by pasture
      </label></div>
      <div class="pasturekey small">${PASTURE_BINS.map((b) => `<span><span class="swatch" data-colour="${b.colour}"></span>${b.label}</span>`).join("")}<span class="muted">kg/ha · ${pastureSource()}, ${shortDay([...state.pasture.values()].map((v) => v.date).sort().pop())}</span></div>` : ""}
    <p class="muted small gap-top"><span class="swatch" data-colour="#5FBE8E"></span>A green outline marks paddocks open into each other; green gates are open.</p>
    <p class="muted small">Imagery is chosen with the layers button at the bottom-left of the map.</p>`;
}

function toolsHtml() {
  const qld = state.meta.tileSources.find((s) => s.cache);
  return `
    ${canEdit() ? `
      <h3>Import</h3>
      <p class="muted small">Everything is shown for you to check before anything is added.</p>
      <div class="importlist">
        <button class="btn" data-import="session"><b>Import a cattle session…</b><span>From the scales: Gallagher TSi, TWR-5 or APS (.csv)</span></button>
        <button class="btn" data-import="nlis"><b>Import an NLIS report…</b><span>Cattle moved off or onto the PIC, tag by tag, from the NLIS database (.txt)</span></button>
        <button class="btn" data-import="killsheet"><b>Import a kill sheet…</b><span>The processor's assessment sheet and invoice, e.g. Hewitt (.xlsx or .csv)</span></button>
        <button class="btn" data-import="map"><b>Import a map file…</b><span>Paddocks, water points and gates: AgriWebb, Google Earth, shapefile</span></button>
        <button class="btn" data-import="records"><b>Import AgriWebb records…</b><span>Mob list, paddock list, movements, rainfall (.xlsx)</span></button>
        <button class="btn" data-import="pasture"><b>Import a pasture report…</b><span>Cibo Labs PastureKey or Pasture Biomass (.zip), or a FORAGE data file (.csv)</span></button>
        <button class="btn" data-import="optiweigh"><b>Import Optiweigh weights…</b><span>The raw individual data from the Optiweigh portal (.csv)</span></button>
        <button class="btn" id="openTidy"><b>Tidy paddock boundaries…</b><span>Find paddocks that overlap along a fence, or a boundary that crosses itself, and fix the small overlaps</span></button>
        <button class="btn" id="findGates"><b>Find gates that were probably left open…</b><span>From the pasture readings, for the time before this app (AgriWebb kept no gate records)</span></button>
      </div>
    ` : ""}

    <h3>Owner updates</h3>
    <p class="muted small">For the owners of agisted cattle: what's changed with their mobs since the last update, ready to copy into an email or save as a PDF.</p>
    <div class="btns"><button class="btn" id="openOwnerUpdates">Owner updates…</button></div>

    <h3>NLIS check</h3>
    <p class="muted small">Where the NLIS record for the PIC and the app disagree: tags NLIS still holds here that the app has as gone, tags it holds that the app doesn't know, and animals on hand that NLIS says left.</p>
    <div class="btns"><button class="btn" id="openNlis">NLIS check…</button></div>

    <h3>Ruminati</h3>
    <p class="muted small">The figures Ruminati's emissions report asks for, worked out from the mob records.</p>
    <div class="btns"><button class="btn" id="openRuminati">Cattle page inputs…</button></div>

    <h3>Optiweigh</h3>
    <div id="owBox"><p class="muted small">Loading…</p></div>

    <h3>Print a map</h3>
    <p class="muted small">A map to hand to a contractor: open gates and the paddocks they join, which mob is where, and the job marked on it. A4 or A3, on paper or as a PDF.</p>
    <div class="btns"><a class="btn" href="/print.html" target="_blank" rel="noopener">Print map…</a></div>

    <h3>Export</h3>
    <p class="muted small">The whole map, every field included. Keep a copy somewhere safe.</p>
    <div class="btns">
      <a class="btn" href="/api/export/map.geojson" download>GeoJSON</a>
      <a class="btn" href="/api/export/map.kml" download>Google Earth (KML)</a>
    </div>
    <p class="muted small">Just the paddock boundaries, with each paddock's name and area. This is the file to send Cibo Labs (or anyone else who needs the paddocks) when the fences change.</p>
    <div class="btns"><a class="btn" href="/api/export/paddocks.geojson" download>Paddock boundaries (GeoJSON)</a></div>

    ${qld ? `
      <h3>Offline map</h3>
      <p class="muted small">Saves ${escapeHtml(qld.label)} imagery for the whole property to this device, so the map works out of signal.</p>
      <div class="f"><label for="offZoom">Detail</label>
        <select id="offZoom">
          <option value="15">Paddock level (smallest)</option>
          <option value="16" selected>Troughs and gates visible</option>
          <option value="17">Fine detail (largest)</option>
        </select>
      </div>
      <div id="offlineStatus"></div>
      <div class="btns"><button class="btn" id="offlineBtn">Save map for offline</button></div>
    ` : ""}

    <h3>Offline herd and records</h3>
    <p class="muted small">The app keeps a copy of the mobs, gates, rain and notes on this phone by itself whenever it's opened with signal. This also saves every animal's own page, so animals can be looked up and recorded out of signal. A few thousand small downloads: best on Wi-Fi.</p>
    <div id="herdStatus"><p class="muted small">${localGet("offlineCopyAt") ? `Copy last kept ${when(Number(localGet("offlineCopyAt")))}.` : "No copy kept yet."}</p></div>
    <div class="btns"><button class="btn" id="herdBtn">Save herd for offline</button></div>

    <h3>Users and passwords</h3>
    <p class="muted small">${canEdit() ? "Add people who can use the app (view only or administrator), reset passwords, and change your own." : "Change your password."}</p>
    <div class="btns"><button class="btn" id="openUsers">${canEdit() ? "Users and passwords…" : "Change my password…"}</button></div>

    ${canEdit() ? `
      <h3>Backups</h3>
      <p class="muted small">The database copies itself every night on the server. Download a copy now and then to keep somewhere else as well.</p>
      <div id="backups"></div>
      <div class="btns"><a class="btn" href="/api/backup/download" download>Download a backup</a></div>

      <h3>Recently deleted</h3>
      <div id="deleted"><button class="btn" id="showDeleted">Show</button></div>
    ` : ""}`;
}

function bindOverview() {
  const body = $("#panelBody");
  const rainEl = $("#rainTab", body);
  if (rainEl) renderRain(rainEl, { canEdit: canEdit(), toast });
  const rotationEl = $("#rotationTab", body);
  if (rotationEl) renderRotation(rotationEl, ctx);
  const pastureEl = $("#pastureTab", body);
  if (pastureEl) renderPasture(pastureEl, ctx);
  const animalsEl = $("#animalsTab", body);
  if (animalsEl) renderAnimalsTab(ctx, animalsEl);
  body.querySelectorAll("[data-tab]").forEach((b) => {
    b.onclick = () => { state.tab = b.dataset.tab; localSet("tab", state.tab); render(); };
  });
  body.querySelectorAll("tr.row[data-id]").forEach((tr) => {
    tr.onclick = () => select(Number(tr.dataset.id), { zoom: true });
  });
  body.querySelectorAll("tr.row[data-mob]").forEach((tr) => {
    tr.onclick = () => selectMob(Number(tr.dataset.mob));
  });
  body.querySelectorAll("th[data-sort]").forEach((th) => {
    th.onclick = () => {
      const k = th.dataset.sort;
      state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : k === "ha" || k === "head" || k === "rest" || k === "grazed" ? -1 : 1 };
      render();
    };
  });
  body.querySelectorAll("[data-layer]").forEach((cb) => {
    cb.onchange = () => farm.setKindVisible(cb.dataset.layer, cb.checked);
  });
  const planLg = $("#planLegend", body);
  if (planLg) bindPlanLegend(planLg);
  const ciboToggle = $("[data-cibolayer]", body);
  const ciboBox = $("#ciboBox", body);
  const ciboPrefs = { get: localGet, set: localSet };
  if (ciboToggle && ciboBox) {
    if (ciboToggle.checked) ciboControls(ciboBox, ciboLayer, ciboPrefs);
    ciboToggle.onchange = () => {
      localSet("ciboLayer", ciboToggle.checked ? "1" : "0");
      if (ciboToggle.checked) ciboControls(ciboBox, ciboLayer, ciboPrefs);
      else { ciboLayer.hide(); ciboBox.innerHTML = ""; }
    };
  }
  const planToggle = $("[data-planlayer]", body);
  if (planToggle) planToggle.onchange = async () => {
    localSet("planLayer", planToggle.checked ? "1" : "0");
    planLayer.setVisible(planToggle.checked);
    if (planToggle.checked) await drawPlanLayer();
    const lg = $("#planLegend");
    if (lg) { lg.innerHTML = planLegendHtml(); paintSwatches(lg); bindPlanLegend(lg); }
  };
  const mgmtToggle = $("[data-mgmt]", body);
  if (mgmtToggle) mgmtToggle.onchange = () => {
    localSet("showMgmt", mgmtToggle.checked ? "1" : "0");
    setFeatures(allFeatures);
    render();
  };
  const mobsToggle = $("[data-mobs]", body);
  if (mobsToggle) mobsToggle.onchange = () => {
    localSet("hideMobs", mobsToggle.checked ? "0" : "1");
    mobLayer.setVisible(mobsToggle.checked);
  };
  const pastureToggle = $("[data-pasture]", body);
  if (pastureToggle) pastureToggle.onchange = () => {
    localSet("pastureLayer", pastureToggle.checked ? "1" : "0");
    paintPasture();
  };
  paintSwatches(body);

  body.querySelectorAll("[data-import]").forEach((b) => {
    b.onclick = () => startImport(b.dataset.import);
  });

  loadOptiweigh(ctx, $("#owBox", body));
  const pl = $("#openPlan", body);
  if (pl) pl.onclick = () => openPlan(ctx);
  const reg = $("#openRegister", body);
  if (reg) reg.onclick = () => openRegister(ctx);
  const mov = $("#openMovements", body);
  if (mov) mov.onclick = () => openMovements(ctx);
  const us = $("#openUsers", body);
  if (us) us.onclick = () => openUsers(ctx);
  const nl = $("#openNlis", body);
  if (nl) nl.onclick = () => openNlisCheck(ctx);
  const ou = $("#openOwnerUpdates", body);
  if (ou) ou.onclick = () => openOwnerUpdates(ctx);
  const ru = $("#openRuminati", body);
  if (ru) ru.onclick = () => openRuminati(ctx);
  const td = $("#openTidy", body);
  if (td) td.onclick = () => openTidy(ctx);
  const fg = $("#findGates", body);
  if (fg) fg.onclick = () => openGateFinder($("#dialog"), {
    toast,
    done: async (message, batch) => {
      await ctx.refresh();
      toast(message, batch ? { action: { label: "Undo", run: async () => {
        try { await send("POST", `/api/undo/${batch}`); await ctx.refresh(); toast("Undone"); }
        catch (e) { toast(e.message, { error: true }); }
      } } } : {});
    },
  });

  const off = $("#offlineBtn", body);
  if (off) off.onclick = () => runOffline();
  if (state.offlineRun) showOfflineProgress();
  const herd = $("#herdBtn", body);
  if (herd) herd.onclick = async () => {
    herd.disabled = true;
    const st = $("#herdStatus");
    try {
      await keepOfflineCopy(true, (done, total) => {
        const el = $("#herdStatus");
        if (el) el.innerHTML = `<p class="muted small">Saving… ${done.toLocaleString()} of ${total.toLocaleString()}</p>`;
      });
      toast("Herd and records saved to this phone for offline");
    } catch (e) {
      toast(e.message, { error: true });
    }
    herd.disabled = false;
    const el = $("#herdStatus") || st;
    if (el) el.innerHTML = `<p class="muted small">Copy last kept ${when(Date.now())}.</p>`;
  };

  const bk = $("#backups", body);
  if (bk) get("/api/backups").then((list) => {
    bk.innerHTML = list.length
      ? `<p class="small">Last nightly backup: ${when(list[0].at)} · ${list.length} kept</p>`
      : '<p class="muted small">No nightly backup yet.</p>';
  }).catch(() => {});
  const del = $("#showDeleted", body);
  if (del) del.onclick = () => showDeleted();
}

/**
 * Opens the import dialog for one kind of file. A map import refits the map
 * to the property; any import that came in as one action (a cattle session)
 * can be undone from its confirmation.
 */
function startImport(kind, mobId = null) {
  openImport($("#dialog"), state.meta, async (message, batch) => {
    await loadStock();
    await loadFeatures();
    if (kind === "map") farm.fitAll();
    render();
    toast(message, batch ? { action: { label: "Undo", run: async () => {
      try { await send("POST", `/api/undo/${batch}`); await ctx.refresh(); toast("Undone"); }
      catch (e) { toast(e.message, { error: true }); }
    } } } : {});
  }, { kind, mobId });
}

/* ------------------------------ rotation plan layer ------------------------------ */

let planLayer = null;
/** Cibo's feed maps over the farm map, when ticked in Layers. */
let ciboLayer = null;
let shownPlan = null;
/** Draws the rotation plan on the map, if that layer is on. */
async function drawPlanLayer() {
  if (!planLayer?.on) return;
  try {
    shownPlan = await getPlan();
    planLayer.draw(shownPlan, state.features.filter((f) => f.properties.kind === "paddock"));
  } catch (e) {
    toast(`The rotation plan couldn't be shown: ${e.message}`, { error: true });
  }
}
/** Which colour is which mob, under the layer's tick box. Click a mob to show only it. */
function planLegendHtml() {
  if (localGet("planLayer") !== "1" || !shownPlan?.ok) return "";
  const focus = planLayer?.focus ?? null;
  return `<ul class="planlegend small">${planMobs(shownPlan).map((m, i) => `
    <li${focus && focus !== m.key ? ' class="dim"' : ""}><button class="linkbtn plfocus${focus === m.key ? " on" : ""}" data-planfocus="${escapeHtml(m.key)}" title="${escapeHtml(m.mob)}"><span class="swatch" data-colour="${colourOf(i)}"></span><b>${escapeHtml(shortName(m))}</b></button>
      <span class="muted">${m.head} hd · in ${escapeHtml(m.paddocks.join(" + "))}${m.rotation ? ` · rotates around ${m.rotation.names.map(escapeHtml).join(", ")}` : ""}</span></li>`).join("")}
  </ul>
  ${focus ? '<div class="btns"><button class="btn" data-planfocus="">Show all mobs</button></div>' : ""}
  <p class="muted tiny">Click a mob to show only its plan, with each stop's paddock and dates. Solid fill: the paddocks a mob rotates around. Dashed outline: where a mob without a rotation group is now and its next stops. The line runs from where it is now through its next paddocks in order: solid for the next move, dashed after that, which is rougher.</p>`;
}

/** Clicking a mob in the legend shows only its plan; again (or "Show all") shows every mob. */
function bindPlanLegend(root) {
  root.querySelectorAll("[data-planfocus]").forEach((b) => {
    b.onclick = () => {
      const key = b.dataset.planfocus || null;
      planLayer.focus = planLayer.focus === key ? null : key;
      drawPlanLayer();
      const lg = $("#planLegend");
      if (lg) { lg.innerHTML = planLegendHtml(); paintSwatches(lg); bindPlanLegend(lg); }
    };
  });
}

/** Swatch colours are set through the CSSOM, which the CSP allows, not style attributes. */
function paintSwatches(root) {
  root.querySelectorAll(".swatch[data-colour]").forEach((s) => { s.style.background = s.dataset.colour; });
}

async function showDeleted() {
  const el = $("#deleted");
  try {
    const rows = await get("/api/features/deleted");
    if (rows.length === 0) { el.innerHTML = `<p class="muted small">Nothing has been deleted.</p>`; return; }
    el.innerHTML = `<table class="list"><tbody>${rows.map((r) => `
      <tr><td>${escapeHtml(r.name || "(unnamed)")} <span class="muted">${escapeHtml(kindLabel(r.kind))}</span></td>
      <td class="muted">${when(r.deleted_at)}</td>
      <td class="num"><button class="btn" data-restore="${r.id}">Restore</button></td></tr>`).join("")}
    </tbody></table>`;
    el.querySelectorAll("[data-restore]").forEach((b) => {
      b.onclick = () => restore(Number(b.dataset.restore));
    });
  } catch (e) {
    toast(e.message, { error: true });
  }
}

async function restore(id) {
  try {
    const f = await send("POST", `/api/features/${id}/restore`);
    upsert(f);
    select(f.id, { zoom: true });
    toast(`Restored ${f.properties.name || "feature"}`);
  } catch (e) {
    toast(e.message, { error: true });
  }
}

/* outbox: changes made out of signal */

function showOutboxButton(items) {
  const btn = $("#outboxBtn");
  if (!btn) return;
  const waiting = items.filter((i) => i.status === "waiting").length;
  const failed = items.filter((i) => i.status === "failed").length;
  const st = syncState();
  btn.hidden = !waiting && !failed;
  btn.classList.toggle("bad", failed > 0 || st === "signin");
  btn.textContent = st === "signin" && waiting ? `Sign in to send ${waiting}`
    : st === "sending" ? `Sending ${waiting}…`
    : [waiting ? `${waiting} waiting to send` : "", failed ? `${failed} not sent` : ""].filter(Boolean).join(" · ");
}

async function openOutbox() {
  const d = $("#dialog");
  const items = await outboxList();
  const st = syncState();
  d.innerHTML = `
    <div class="dlg narrow">
      <header><h2>Changes on this phone</h2></header>
      <div class="body">
        <p class="muted small">${st === "signin"
          ? "The sign-in has lapsed, so these can't be sent yet. Press <b>Sign in again</b>; nothing here is lost."
          : st === "offline" || !navigator.onLine
            ? "No signal at the moment. These send by themselves once the phone is back in range and the app is open."
            : "These are sent in the order they were made, with the time they were made."}</p>
        ${items.length ? `<ul class="outbox">${items.map((i) => `
          <li class="${i.status}">
            <div class="grow">${escapeHtml(i.label)}
              <div class="muted tiny">Made ${when(i.created)}${i.status === "failed" ? ` · <b>Not sent: ${escapeHtml(i.error || "")}</b>` : ""}</div></div>
            <button class="linkbtn" data-drop="${i.id}" data-waiting="${i.status === "failed" ? "" : "1"}">Discard</button>
          </li>`).join("")}</ul>` : '<p class="muted small">Nothing waiting.</p>'}
        ${items.some((i) => i.status === "failed") ? '<p class="muted small">A change the server turned down (say the mob had already been merged) is kept here so you can see what it was. Make it again the right way, then discard it.</p>' : ""}
      </div>
      <footer>
        <button class="btn" id="obClose">Close</button>
        ${st === "signin" ? '<button class="btn primary" id="obSignIn">Sign in again</button>' : '<button class="btn primary" id="obSend">Send now</button>'}
      </footer>
    </div>`;
  $("#obClose", d).onclick = () => d.close();
  const sendBtn = $("#obSend", d);
  if (sendBtn) sendBtn.onclick = async () => {
    sendBtn.disabled = true;
    await sendWaiting();
    openOutbox();
  };
  const signIn = $("#obSignIn", d);
  // A full page load goes through Cloudflare's sign-in and back; the waiting
  // changes are kept on the phone and go once it's done.
  if (signIn) signIn.onclick = () => { location.href = "/"; };
  d.querySelectorAll("[data-drop]").forEach((b) => {
    b.onclick = async () => {
      const msg = b.dataset.waiting
        ? "Discard this change? It won't be sent.\n\nOnly do this if it's stuck: if it already reached the server, it stays recorded there."
        : "Discard this change? It won't be sent.";
      if (!confirm(msg)) return;
      await dropWaiting(b.dataset.drop);
      openOutbox();
    };
  });
  if (!d.open) d.showModal();
}

/**
 * Fetches what the app needs out of signal so the service worker keeps a copy:
 * mobs, gates, rain, notes, every animal's summary, each mob's history and
 * animals, each paddock's grazing. With `animals`, every animal still on hand
 * gets its own page kept too (a few thousand small requests: best on Wi-Fi).
 * Without it, it runs at most every six hours, quietly, when the app opens.
 */
async function keepOfflineCopy(animals, onProgress = () => {}) {
  if (!offlineSupported()) throw new Error("Offline copies only work through the app's https:// address");
  if (!animals) {
    const last = Number(localGet("offlineCopyAt") || 0);
    if (Date.now() - last < 6 * 3_600_000) return 0;
  }
  const paddocks = state.features.filter((f) => f.properties.kind === "paddock");
  const urls = [
    "/api/meta", "/api/features", "/api/mobs", "/api/stock", "/api/grazing", "/api/gates", "/api/pasture/latest",
    "/api/rain", "/api/notes", "/api/animals?status=all&limit=50000", "/api/animals/unplaced",
    ...state.mobs.flatMap((m) => [`/api/mobs/${m.id}/events`, `/api/mobs/${m.id}/animals`]),
    ...paddocks.map((f) => `/api/paddocks/${f.id}/grazing`),
  ];
  let all = null;
  const run = async (list, base, total) => {
    let next = 0, done = 0;
    const worker = async () => {
      while (next < list.length) {
        const u = list[next++];
        try {
          const r = await fetch(u, { headers: { Accept: "application/json" } });
          if (u.startsWith("/api/animals?status=all")) all = await r.json();
          else if (u === "/api/notes") {
            const notes = await r.json();
            // Photos on notes too, so they show out of signal.
            for (const n of notes) if (n.photo) await fetch(n.photo).catch(() => {});
          } else await r.arrayBuffer();
        } catch { /* skipped; the rest still help */ }
        onProgress(base + ++done, total);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  };
  await run(urls, 0, urls.length);
  if (animals && all?.animals) {
    const pages = all.animals.filter((a) => a.status === "alive").map((a) => `/api/animals/${a.id}`);
    await run(pages, urls.length, urls.length + pages.length);
  }
  localSet("offlineCopyAt", String(Date.now()));
  return urls.length;
}

/* offline map */

async function runOffline() {
  if (!offlineSupported()) {
    toast(location.protocol === "https:"
      ? "Offline storage is still starting up — reload the page and try again."
      : "Offline maps only work when the app is opened through its https:// address, not the local one.", { error: true });
    return;
  }
  const src = state.meta.tileSources.find((s) => s.cache);
  const all = L.featureGroup(state.features.filter((f) => f.properties.kind !== "infrastructure").map((f) => farm.layerFor(f.id)).filter(Boolean));
  if (!all.getLayers().length) { toast("Import or draw the paddocks first", { error: true }); return; }
  const bounds = all.getBounds().pad(0.05);
  const maxZ = Number($("#offZoom").value);
  const tiles = tilesFor(bounds, 10, maxZ);
  const mb = Math.round(tiles.length * 18 / 1024);
  if (!confirm(`This saves about ${tiles.length.toLocaleString()} imagery tiles (~${mb} MB) to this device. Best done on Wi-Fi. Continue?`)) return;

  const ctrl = new AbortController();
  state.offlineRun = { total: tiles.length, done: 0, failed: 0, ctrl };
  showOfflineProgress();
  const res = await downloadTiles(src.id, tiles, (done, failed) => {
    Object.assign(state.offlineRun, { done, failed });
    showOfflineProgress();
  }, ctrl.signal);
  const aborted = ctrl.signal.aborted;
  state.offlineRun = null;
  localSet("offlineSaved", String(Date.now()));
  render();
  toast(aborted ? "Stopped saving the offline map"
    : res.failed ? `Offline map saved, but ${res.failed} tiles failed — run it again to fill the gaps`
    : "Offline map saved to this device");
}

function showOfflineProgress() {
  const el = $("#offlineStatus");
  const run = state.offlineRun;
  if (!el) return;
  const btn = $("#offlineBtn");
  if (!run) {
    const saved = localGet("offlineSaved");
    el.innerHTML = saved ? `<p class="muted small">Last saved ${when(Number(saved))}.</p>` : "";
    return;
  }
  const pct = Math.round((run.done / run.total) * 100);
  el.innerHTML = `<div class="progress"><i></i></div><p class="muted small">${run.done.toLocaleString()} of ${run.total.toLocaleString()} tiles${run.failed ? ` · ${run.failed} failed` : ""}</p>`;
  el.querySelector(".progress i").style.width = `${pct}%`;
  if (btn) { btn.textContent = "Stop"; btn.onclick = () => run.ctrl.abort(); }
}

/* feature detail */

function featureBody(f) {
  const p = f.properties;
  return { kind: p.kind, name: p.name, subtype: p.subtype, props: p.props };
}

function kindFields(kind, props) {
  const v = (k) => escapeHtml(props?.[k] ?? "");
  if (kind === "paddock") return `
    <div class="row2">
      <div class="f"><label for="fCrop">Pasture / crop</label><input id="fCrop" value="${v("crop")}" placeholder="e.g. Natural grasses"></div>
      <div class="f"><label for="fGraz">Grazable ha</label><input id="fGraz" type="number" min="0" step="0.1" value="${v("grazable_ha")}" placeholder="all of it"></div>
    </div>
    <div class="f"><label for="fFloor">Leave at least (kg/ha)</label>
      <input id="fFloor" type="number" min="100" max="5000" step="50" inputmode="numeric" value="${v("residual_kg_ha")}" placeholder="the farm's rule">
      <p class="muted tiny">For poorer country that never carries much (BronzeLeaf, Silverleaf): the Rotation tab grazes it down to this instead of the farm's rule. Blank uses the farm's rule.</p>
    </div>
    <div class="f"><label for="fYards">Getting cattle to the yards</label>
      <select id="fYards">
        <option value=""${!props?.yards_access ? " selected" : ""}>Work it out from the map</option>
        <option value="easy"${props?.yards_access === "easy" ? " selected" : ""}>Easy: a laneway or short muster to the yards</option>
        <option value="hard"${props?.yards_access === "hard" ? " selected" : ""}>Hard: timbered or a long muster</option>
      </select>
      <p class="muted tiny">Used by the Rotation tab for a mob's last paddock before it leaves, so it can be got to the yards quickly if the trucking date changes.</p>
    </div>`;
  if (kind === "water") return `
    <div class="f"><label for="fCap">Capacity (litres)</label><input id="fCap" type="number" min="0" step="100" value="${v("capacity_l")}"></div>`;
  return "";
}

function readKindFields(kind, props) {
  const out = { ...props };
  const set = (k, val) => { if (val === "" || val == null) delete out[k]; else out[k] = val; };
  if (kind === "paddock") {
    set("crop", $("#fCrop")?.value.trim());
    const g = $("#fGraz")?.value;
    set("grazable_ha", g === "" ? "" : Number(g));
    set("yards_access", $("#fYards")?.value || "");
    const fl = $("#fFloor")?.value.trim() ?? "";
    set("residual_kg_ha", fl === "" ? "" : Number(fl));
  }
  if (kind === "water") {
    const c = $("#fCap")?.value;
    set("capacity_l", c === "" ? "" : Number(c));
  }
  set("notes", $("#fNotes")?.value.trim());
  return out;
}

/**
 * The "kind of …" choices for a feature type, as a drop-down. A value already
 * saved that isn't on the list (from an import, or typed in before) is kept
 * as its own choice so saving doesn't lose it.
 */
function subtypeOptions(kind, current) {
  const list = kindDef(kind).subtypes;
  const extra = current && !list.includes(current) ? [current] : [];
  return [`<option value=""${current ? "" : " selected"}>—</option>`,
    ...[...list, ...extra].map((s) => `<option value="${escapeHtml(s)}"${s === current ? " selected" : ""}>${escapeHtml(s)}</option>`)].join("");
}

function detailFormHtml(kind, name, subtype, props, cls) {
  const def = kindDef(kind);
  const kinds = state.meta.kinds.filter((k) => k.geoms.includes(cls));
  return `
    <div class="f"><label for="fName">Name</label><input id="fName" value="${escapeHtml(name)}" autocomplete="off"></div>
    <div class="row2">
      <div class="f"><label for="fKind">Type</label>
        <select id="fKind">${kinds.map((k) => `<option value="${k.id}"${k.id === kind ? " selected" : ""}>${escapeHtml(k.label)}</option>`).join("")}</select>
      </div>
      <div class="f"><label for="fSub">Kind of ${escapeHtml(def.label.toLowerCase())}</label>
        <select id="fSub">${subtypeOptions(kind, subtype || "")}</select>
      </div>
    </div>
    <div id="kindFields">${kindFields(kind, props)}</div>
    <div class="f"><label for="fNotes">Notes</label><textarea id="fNotes">${escapeHtml(props?.notes || "")}</textarea></div>`;
}

function geomClassOf(g) {
  return g.type === "Point" ? "point" : g.type.includes("Line") ? "line" : "polygon";
}

function featureHtml(f) {
  const p = f.properties;
  const props = p.props || {};
  const cls = geomClassOf(f.geometry);
  const inPaddock = p.kind !== "paddock" ? featureAt(state.features, pointOf(f)) : null;

  const facts = [];
  // Paddocks leave out the area and when the shape last changed: David finds
  // them noise there (the area is in the paddock list, the changes in History).
  const isPaddock = p.kind === "paddock";
  if (p.area_ha != null && !isPaddock) facts.push(["Mapped area", ha(p.area_ha)]);
  const openTo = p.kind === "paddock" ? state.openGroups?.get(f.id) : null;
  if (openTo?.length) {
    const via = state.gates.filter((g) => g.state === "open" && g.paddocks.includes(f.id)).map((g) => g.name);
    facts.push(["Open to", `<span class="inuse">${openTo.map((id) => escapeHtml(state.byId.get(id)?.properties.name ?? "")).join(", ")}</span>${via.length ? ` <span class="muted">via ${via.map(escapeHtml).join(", ")}</span>` : ""}`]);
  }
  if (props.grazable_ha) facts.push(["Grazable", ha(Number(props.grazable_ha))]);
  if (props.residual_kg_ha) facts.push(["Leave at least", `${nf0.format(props.residual_kg_ha)} kg/ha`]);
  if (props.yards_access) facts.push(["To the yards", props.yards_access === "easy" ? "Easy (laneway or short muster)" : "Hard (timbered or long muster)"]);
  if (props.agriwebb_area_ha && !isPaddock) facts.push(["AgriWebb said", ha(Number(props.agriwebb_area_ha))]);
  if (p.length_m != null) facts.push(["Length", km(p.length_m)]);
  if (inPaddock) facts.push(["In paddock", escapeHtml(inPaddock.properties.name)]);
  if (props.capacity_l) facts.push(["Capacity", `${nf0.format(props.capacity_l)} L`]);
  if (!canEdit() && props.crop) facts.push(["Pasture", escapeHtml(props.crop)]);
  if (!isPaddock) facts.push(["Last changed", when(p.updated_at)]);

  const readOnly = !canEdit()
    ? (props.notes ? `<h3>Notes</h3><p>${escapeHtml(props.notes)}</p>` : "")
    : "";

  return `
    <button class="linkbtn back" id="back">← All paddocks</button>
    <h2>${escapeHtml(p.name || "(unnamed)")}</h2>
    <p class="sub"><span class="swatch" data-colour="${kindColour(p.kind, p.subtype)}"></span>${escapeHtml(kindLabel(p.kind))}${p.subtype ? ` · ${escapeHtml(p.subtype)}` : ""}</p>
    ${isGate(f) ? gatePanelHtml() : ""}
    ${p.kind === "paddock" ? `<h3>Grazing history</h3><div id="grazing"><p class="muted small">Loading…</p></div>` : ""}
    ${facts.length ? `<dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>` : ""}
    ${p.kind === "paddock" ? stockHtml(f) : ""}
    ${p.kind === "paddock" ? camerasSectionHtml() : ""}
    ${p.kind === "paddock" ? feedCheckSectionHtml() : ""}
    ${p.kind === "paddock" ? plantingsSectionHtml() : ""}
    ${p.kind === "paddock" && state.pasture.has(f.id) ? `<h3>Pasture</h3><div id="paddockPasture"><p class="muted small">Loading…</p></div>` : ""}
    ${p.kind === "paddock" ? `
      <h3>Who was here</h3>
      <div class="row2"><div class="f"><label for="whoDate">On</label><input type="date" id="whoDate" value="${todayIso()}"></div><div></div></div>
      <div id="whoHere"><p class="muted small">Loading…</p></div>` : ""}
    ${readOnly}
    ${notesSectionHtml(canEdit())}
    ${canEdit() ? `
      <h3>Details</h3>
      ${detailFormHtml(p.kind, p.name, p.subtype, props, cls)}
      <div class="btns">
        <button class="btn primary" id="save">Save</button>
        <button class="btn" id="reshape">${cls === "point" ? "Move" : "Edit shape"}</button>
        ${p.kind === "paddock" ? `<button class="btn" id="split">Split paddock</button>` : ""}
        <button class="btn danger" id="delete">Delete</button>
      </div>` : ""}
    <h3>History</h3>
    <ul class="history" id="history"><li class="muted">Loading…</li></ul>`;
}

function bindFeature(f) {
  const body = $("#panelBody");
  paintSwatches(body);
  body.querySelectorAll("tr.row[data-mob]").forEach((tr) => {
    tr.onclick = () => selectMob(Number(tr.dataset.mob));
  });
  $("#back").onclick = () => select(null);
  if (f.properties.kind === "paddock") { loadGrazing(f); loadWhoHere(f); loadPlantings(ctx, f, body); loadFeedChecks(ctx, f, body); loadCameras(ctx, f, body); }
  const pp = $("#paddockPasture");
  if (pp) renderPaddockPasture(pp, f.id, grazable(f) || f.properties.area_ha || 0, () => state.selectedId === f.id);
  if (isGate(f)) loadGatePanel(ctx, f, body);
  loadNotes(ctx, "feature", f.id, body, f.properties.name || kindLabel(f.properties.kind));
  loadHistory(f.id);
  if (!canEdit()) return;

  $("#fKind").onchange = () => {
    const k = $("#fKind").value;
    $("#kindFields").innerHTML = kindFields(k, f.properties.props);
    $("#fSub").innerHTML = subtypeOptions(k, "");
  };
  $("#save").onclick = async () => {
    const kind = $("#fKind").value;
    try {
      const saved = await send("PUT", `/api/features/${f.id}`, {
        kind,
        name: $("#fName").value,
        subtype: $("#fSub").value,
        props: readKindFields(kind, f.properties.props),
        geometry: f.geometry,
        rev: f.properties.rev,
      });
      upsert(saved);
      render();
      toast("Saved");
    } catch (e) {
      toast(e.message, { error: true });
    }
  };
  $("#reshape").onclick = () => startReshape();
  const split = $("#split");
  if (split) split.onclick = () => startSplit();
  $("#delete").onclick = async () => {
    const name = f.properties.name || kindLabel(f.properties.kind).toLowerCase();
    if (!confirm(`Delete ${name}? It can be restored from Tools → Recently deleted.`)) return;
    try {
      await send("DELETE", `/api/features/${f.id}`);
      drop(f.id);
      state.selectedId = null;
      render();
      toast(`Deleted ${name}`, { action: { label: "Undo", run: () => restore(f.id) } });
    } catch (e) {
      toast(e.message, { error: true });
    }
  };
}

const ACTIONS = { create: "Created", update: "Edited", delete: "Deleted", restore: "Restored", split: "Split" };

async function loadHistory(id) {
  try {
    const revs = await get(`/api/features/${id}/history`);
    const el = $("#history");
    if (!el || state.selectedId !== id) return;
    el.innerHTML = revs.slice(0, 30).map((r) => `
      <li><span class="when">${when(r.ts)}</span>
      <span>${ACTIONS[r.action] || r.action}${r.username ? ` by ${escapeHtml(r.username)}` : ""}${r.area_ha != null ? ` · ${ha(r.area_ha)}` : ""}</span></li>`).join("");
  } catch {
    const el = $("#history");
    if (el) el.innerHTML = `<li class="muted">History is not available offline.</li>`;
  }
}

/* new feature */

function renderNew(def, geometry) {
  const cls = geomClassOf(geometry);
  $("#panelBody").innerHTML = `
    <h2>New ${escapeHtml(def.label.toLowerCase())}</h2>
    <p class="sub" id="newMeasure"></p>
    ${detailFormHtml(def.id, "", "", {}, cls)}
    <div class="btns">
      <button class="btn primary" id="save">Save</button>
      <button class="btn" id="discard">Discard</button>
    </div>`;
  showRoughSize(geometry);
  $("#fName").focus();
  $("#fKind").onchange = () => {
    const k = $("#fKind").value;
    $("#kindFields").innerHTML = kindFields(k, {});
    $("#fSub").innerHTML = subtypeOptions(k, "");
  };
  $("#discard").onclick = () => { editor.cancel(); endMode(); render(); };
  $("#save").onclick = async () => {
    const kind = $("#fKind").value;
    try {
      const saved = await send("POST", "/api/features", {
        kind,
        name: $("#fName").value,
        subtype: $("#fSub").value,
        props: readKindFields(kind, {}),
        geometry,
      });
      editor.finish();
      endMode();
      upsert(saved);
      select(saved.id);
      const done = `Saved ${saved.properties.name || kindLabel(kind).toLowerCase()}`;
      toast(saved.warnings ? `${done}. ${saved.warnings.join(" ")}` : done, saved.warnings ? { error: true, ms: 15000 } : {});
    } catch (e) {
      toast(e.message, { error: true });
    }
  };
}

/** A rough size for a freshly drawn shape; the server's figure replaces it on save. */
function showRoughSize(geometry) {
  const el = $("#newMeasure");
  if (!el) return;
  if (geometry.type === "Polygon") {
    const latlngs = geometry.coordinates[0].map(([x, y]) => L.latLng(y, x));
    el.textContent = `About ${ha(roughArea(latlngs) / 10_000)}`;
  } else if (geometry.type === "LineString") {
    let m = 0;
    const c = geometry.coordinates;
    for (let i = 1; i < c.length; i++) m += L.latLng(c[i - 1][1], c[i - 1][0]).distanceTo(L.latLng(c[i][1], c[i][0]));
    el.textContent = `About ${km(m)}`;
  }
}

function roughArea(latlngs) {
  // Spherical excess on the mean radius — within a fraction of a percent,
  // which is plenty for "about".
  const R = 6371008.8, rad = Math.PI / 180;
  let s = 0;
  for (let i = 0; i < latlngs.length; i++) {
    const a = latlngs[i], b = latlngs[(i + 1) % latlngs.length];
    s += (b.lng - a.lng) * rad * (2 + Math.sin(a.lat * rad) + Math.sin(b.lat * rad));
  }
  return Math.abs((s * R * R) / 2);
}

/* split */

function renderSplitName(parent, geometry) {
  $("#panelBody").innerHTML = `
    <h2>Split ${escapeHtml(parent.properties.name || "paddock")}</h2>
    <p class="sub">The part you drew becomes a new paddock. ${escapeHtml(parent.properties.name || "The original")} keeps its name, its history and the rest of the area.</p>
    <div class="f"><label for="fName">New paddock name</label><input id="fName" autocomplete="off"></div>
    <div class="btns">
      <button class="btn primary" id="save">Split</button>
      <button class="btn" id="discard">Cancel</button>
    </div>`;
  $("#fName").focus();
  $("#discard").onclick = () => { editor.cancel(); endMode(); render(); };
  $("#save").onclick = async () => {
    try {
      const res = await send("POST", `/api/features/${parent.id}/split`, {
        geometry, name: $("#fName").value, rev: parent.properties.rev,
      });
      editor.finish();
      endMode();
      upsert(res.parent);
      upsert(res.child);
      select(res.child.id);
      toast(`Split: ${res.child.properties.name} ${ha(res.child.properties.area_ha)}, ${res.parent.properties.name} now ${ha(res.parent.properties.area_ha)}`);
    } catch (e) {
      toast(e.message, { error: true });
    }
  };
}

/* ------------------------------- where am I -------------------------------- */

function toggleLocate() {
  const btn = $("#locateBtn");
  const on = btn.getAttribute("aria-pressed") === "true";
  if (on) {
    farm.stopLocating();
    btn.setAttribute("aria-pressed", "false");
    $("#whereAmI").hidden = true;
    return;
  }
  btn.setAttribute("aria-pressed", "true");
  const where = $("#whereAmI");
  where.hidden = false;
  where.textContent = "Finding you…";
  farm.startLocating(
    (latlng, accuracy) => {
      const p = featureAt(state.features, latlng);
      const acc = accuracy > 30 ? ` (±${Math.round(accuracy)} m)` : "";
      where.textContent = p
        ? `You're in ${p.properties.name} · ${ha(grazable(p))}${acc}`
        : `Not inside a mapped paddock${acc}`;
    },
    (msg) => {
      where.textContent = `Location unavailable: ${msg}`;
      btn.setAttribute("aria-pressed", "false");
      farm.stopLocating();
    }
  );
}

/* ---------------------------------- start ---------------------------------- */

async function start() {
  try {
    state.meta = await get("/api/meta");
  } catch (e) {
    $("#panelBody").innerHTML = `<div class="note err">${escapeHtml(e.message)}</div>`;
    return;
  }
  const m = state.meta;
  document.title = `${m.propertyName} · Grazing`;
  $("#propName").textContent = m.propertyName;
  $("#whoName").textContent = m.user ? `${m.user.username}${m.user.role === "viewer" ? " (view only)" : ""}` : "";
  $("#tools").hidden = !m.canEdit;

  farm = new FarmMap($("#map"), m, {
    onSelect: (id) => select(id),
    onMapClick: () => { if (state.selectedId !== null) select(null); },
    isBusy: () => state.mode !== null,
  });
  editor = new Editor(farm.map);

  mobLayer = new MobLayer(farm, {
    canEdit: m.canEdit,
    isBusy: () => state.mode !== null,
    onSelect: (mob) => selectMob(mob.id),
    onDrop: (mob, paddock) => openMoveDialog(ctx, mob, paddock),
    onMiss: () => toast("Drop the mob inside a paddock", { error: true }),
  });
  if (localGet("hideMobs") === "1") mobLayer.setVisible(false);
  planLayer = new PlanLayer(farm);
  ciboLayer = new CiboLayer(farm);
  // Ticked last time: show the same map and day again (the Layers tab fills in its controls when opened).
  if (localGet("ciboLayer") === "1" && localGet("ciboMap") && localGet("ciboDate")) {
    ciboLayer.load().then((info) => { if (info.configured && info.dates.length) ciboLayer.show(localGet("ciboMap"), info.dates.includes(localGet("ciboDate")) ? localGet("ciboDate") : info.dates[0]); }).catch(() => {});
  }
  if (localGet("planLayer") === "1") { planLayer.setVisible(true); drawPlanLayer(); }
  await loadStock();
  try {
    await loadFeatures();
  } catch (e) {
    toast(e.message, { error: true });
  }
  if (!farm.fitAll()) farm.map.setView(m.mapCentre, m.mapZoom);
  render();

  // Toolbar
  $("#tools").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-draw]");
    if (!b) return;
    if (b.dataset.draw === "more") { showMoreKinds(); return; }
    startDraw(b.dataset.draw);
  });
  $("#modeCancel").onclick = cancelMode;
  $("#modeDone").onclick = () => { if (state.mode === "reshape") saveReshape(); };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.mode && !$("#dialog").open) cancelMode();
  });

  $("#search").addEventListener("change", onSearch);
  $("#search").addEventListener("keydown", (e) => { if (e.key === "Enter") onSearch(); });
  $("#fitBtn").onclick = () => farm.fitAll();
  $("#locateBtn").onclick = toggleLocate;
  const sheetOpen = () => document.querySelector(".app").classList.contains("sheet-open");
  $("#grip").onclick = () => openSheet(!sheetOpen());
  // A swipe on the bar works as well as a tap: up opens, down closes.
  let swipeY = null;
  $("#grip").addEventListener("touchstart", (e) => { swipeY = e.touches[0].clientY; }, { passive: true });
  $("#grip").addEventListener("touchend", (e) => {
    if (swipeY === null) return;
    const dy = e.changedTouches[0].clientY - swipeY;
    swipeY = null;
    if (Math.abs(dy) < 25) return; // a tap; the click handler deals with it
    e.preventDefault();
    openSheet(dy < 0);
  });
  // On a phone, tapping anywhere in the closed sheet opens it too.
  $("#panelBody").addEventListener("click", () => {
    if (!sheetOpen() && matchMedia("(max-width:760px)").matches) openSheet(true);
  });
  // Light or dark mode (theme.js sets it before the page draws).
  const themeBtn = $("#themeBtn");
  const themeLabel = () => { themeBtn.textContent = window.grazingTheme?.get() === "light" ? "☾ Dark" : "☀ Light"; };
  if (themeBtn && window.grazingTheme) {
    themeLabel();
    themeBtn.onclick = () => {
      window.grazingTheme.set(window.grazingTheme.get() === "light" ? "dark" : "light");
      themeLabel();
      render(); // charts pick up the new colours when redrawn
    };
  } else if (themeBtn) themeBtn.hidden = true;

  $("#signOut").onclick = async () => {
    try { await send("POST", "/api/auth/logout"); } finally { location.href = "/"; }
  };

  const net = () => {
    const el = $("#netStatus");
    if (navigator.onLine && !state.offlineCopyAt) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = state.offlineCopyAt ? `Offline — showing the copy from ${when(state.offlineCopyAt)}` : "Offline — showing saved copy";
  };
  window.addEventListener("online", () => { state.offlineCopyAt = null; net(); loadFeatures().then(render).catch(() => {}); });
  window.addEventListener("offline", net);
  // A read answered from the phone's copy says when that copy was kept.
  window.addEventListener("offline-copy", (e) => {
    if (!state.offlineCopyAt || e.detail.at < state.offlineCopyAt) state.offlineCopyAt = e.detail.at;
    net();
  });
  // …and a fresh answer from the server means it's back.
  window.addEventListener("fresh-data", () => { if (state.offlineCopyAt) { state.offlineCopyAt = null; net(); } });
  net();

  // Changes made out of signal: the header shows how many are waiting, and
  // once they've gone the screen is brought up to date.
  onOutboxChange(showOutboxButton);
  $("#outboxBtn").onclick = openOutbox;
  window.addEventListener("outbox-sent", async (e) => {
    state.offlineCopyAt = null; net();
    await ctx.refresh();
    toast(`${e.detail.sent} change${e.detail.sent === 1 ? "" : "s"} made out of signal ${e.detail.sent === 1 ? "has" : "have"} been sent`);
  });
  startSending();
  // Keep the phone's copy of the herd fresh while there's signal.
  if (navigator.onLine) setTimeout(() => keepOfflineCopy(false).catch(() => {}), 8000);

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* offline is a bonus, not a requirement */ });
  }
}

function showMoreKinds() {
  if (state.mode) cancelMode();
  select(null);
  const common = new Set(["paddock", "fence", "water", "infrastructure"]);
  $("#panelBody").innerHTML = `
    <button class="linkbtn back" id="back">← Back</button>
    <h2>Draw something else</h2>
    <div class="btns">${state.meta.kinds.filter((k) => !common.has(k.id)).map((k) =>
      `<button class="btn" data-kind="${k.id}"><span class="swatch" data-colour="${kindColour(k.id)}"></span>${escapeHtml(k.label)}</button>`
    ).join("")}</div>`;
  paintSwatches($("#panelBody"));
  $("#back").onclick = () => render();
  $("#panelBody").querySelectorAll("[data-kind]").forEach((b) => {
    b.onclick = () => startDraw(b.dataset.kind);
  });
  openSheet(true);
}

start();

/* ---------------------------------- mobs ----------------------------------- */

function mobsTable() {
  const importBtn = `<div class="btns"><button class="btn primary" id="openPlan">Rotation planner…</button><button class="btn" id="openRegister">Head count register…</button><button class="btn" id="openMovements">Cattle on and off…</button>${canEdit()
    ? '<button class="btn" data-import="session">Import a cattle session…</button>' : ""}</div>`;
  if (state.mobs.length === 0) {
    return `<p class="muted small">No mobs yet. ${canEdit() ? "Import AgriWebb's mob list (.xlsx) from <b>Tools</b>." : ""}</p>`;
  }
  const mobs = [...state.mobs].sort((a, b) => b.head - a.head);
  const total = (ms) => ms.reduce((s, m) => s + (m.ae_total || 0), 0);
  const rows = (ms) => ms.map((m) => `
    <tr class="row" data-mob="${m.id}">
      <td>${escapeHtml(m.name)}<div class="muted tiny">${escapeHtml(m.paddocks.map((p) => p.name).join(", ") || "not in a paddock")}</div></td>
      <td class="num">${m.head}</td>
      <td class="num">${kg(m.est_weight_kg)}</td>
      <td class="num">${m.ae_total != null ? nf0.format(m.ae_total) : "—"}</td>
    </tr>`).join("");
  // Missed at a muster: listed on their own, still counted in the totals.
  const lost = mobs.filter((m) => m.unaccounted).sort((a, b) => a.unaccounted.since.localeCompare(b.unaccounted.since));
  const placed = mobs.filter((m) => !m.unaccounted);
  const own = mobs.filter((m) => !m.owner);
  const agisted = mobs.filter((m) => m.owner);
  const head = `<thead><tr><th>Mob</th><th class="num">Head</th><th class="num">Weight</th><th class="num">AE</th></tr></thead>`;
  return `
    ${importBtn}
    ${lost.length ? `
      <h3 class="warnc">Unaccounted for · ${nf0.format(lost.reduce((t, m) => t + m.head, 0))} head</h3>
      <table class="list"><tbody>${lost.map((m) => `
        <tr class="row" data-mob="${m.id}">
          <td>${escapeHtml(m.name)}${m.owner ? ` <span class="chip owner">${escapeHtml(m.owner)}</span>` : ""}<div class="muted tiny">${unaccountedText(m)}</div></td>
          <td class="num">${m.head}</td>
        </tr>`).join("")}</tbody></table>
      <p class="muted tiny">Not found at a muster: still on the books and in the totals below, but not on the map. Open one and use <b>Found them…</b> when they turn up.</p>` : ""}
    <h3>Own stock · ${nf0.format(ownHead(own))} head · ${nf0.format(total(own))} AE</h3>
    <table class="list">${head}<tbody>${rows(placed.filter((m) => !m.owner))}</tbody></table>
    ${agisted.length ? `
      <h3>Agistment · ${nf0.format(agistHead(agisted))} head · ${nf0.format(total(agisted))} AE</h3>
      <table class="list">${head}<tbody>${rows(placed.filter((m) => m.owner))}</tbody></table>` : ""}
    <p class="muted small gap-top">AE is worked from each mob's weight (a 450 kg steer = 1 AE).</p>`;
}

function stockHtml(f) {
  const s = state.stock.get(f.id);
  const here = state.mobs.filter((m) => m.paddock_ids.includes(f.id));
  if (!s || here.length === 0) return `<h3>Stock</h3><p class="muted small">No stock recorded here.</p>`;
  const shared = [...new Set(here.flatMap((m) => m.paddocks.filter((p) => p.id !== f.id).map((p) => p.name)))];
  return `
    <h3>Stock</h3>
    <dl class="facts">
      <dt>Stocking rate</dt><dd>${s.ae_per_ha.toFixed(2)} AE/ha</dd>
      ${shared.length ? `<dt>Gates open to</dt><dd>${escapeHtml(shared.join(", "))}</dd>` : ""}
    </dl>
    <table class="list"><tbody>${here.map((m) => `
      <tr class="row" data-mob="${m.id}">
        <td>${escapeHtml(m.name)}${m.owner ? ` <span class="chip owner">${escapeHtml(m.owner)}</span>` : ""}</td>
        <td class="num">${m.head} hd</td>
        <td class="num">${kg(m.est_weight_kg)}</td>
      </tr>`).join("")}</tbody></table>
    ${shared.length ? `<p class="muted small">Stocking rate spreads each mob over every paddock it can reach.</p>` : ""}`;
}

/* ----------------------------- grazing history ----------------------------- */

async function loadGrazing(f) {
  let data;
  try {
    data = await get(`/api/paddocks/${f.id}/grazing`);
  } catch {
    const el = $("#grazing");
    if (el) el.innerHTML = '<p class="muted small">Not available offline.</p>';
    return;
  }
  const el = $("#grazing");
  if (!el || state.selectedId !== f.id) return;
  const h = data.history;
  if (!h) {
    el.innerHTML = data.records_begin
      ? `<p class="muted small">Not grazed since records began on ${day(data.records_begin)}.</p>`
      : '<p class="muted small">No stock records yet.</p>';
    return;
  }
  const area = grazable(f) || 0;
  const status = h.occupied
    ? '<span class="inuse">In use now</span>'
    : `Resting <b>${h.rest_days} days</b>, since ${day(h.last_grazed)}`;

  // Newest first: each stay (every mob in it together) and the empty spells between.
  const items = [
    ...h.stays.map((s) => ({ at: s.from, s })),
    ...h.rests.map((r) => ({ at: r.from, r })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.s ? -1 : 1));
  const dur = (n) => `${nf0.format(n)} day${n === 1 ? "" : "s"}`;
  // ", 234 more on 31 Aug 2026" — the first few; the rest summed up.
  const arrivalsText = (list) => {
    if (!list?.length) return "";
    const shown = list.slice(0, 3).map((a) => `, <b>${nf0.format(a.head)} more</b> on ${day(a.date)}`).join("");
    const rest = list.slice(3);
    return rest.length ? `${shown}, ${nf0.format(rest.reduce((t, a) => t + a.head, 0))} more on ${rest.length} later days` : shown;
  };
  const until = (to) => (to ? day(to) : "now");

  const cap = data.capacity;
  const use = cap ? loadText(cap.ae_year, cap.ae) : null;
  el.innerHTML = `
    <p class="small">${status}</p>
    <dl class="facts">
      ${cap ? `<dt>Carrying capacity</dt><dd>${nf0.format(cap.ae)} AE long-term (${cap.ha_per_ae ? cap.ha_per_ae.toFixed(1) : "—"} ha/AE), condition ${conditionText(cap.condition)} · carried ${nf0.format(cap.ae_year)} AE on average over the last 12 months${use.pct !== null ? ` <span class="${use.cls}">(${use.pct}%)</span>` : ""}
        <div class="muted tiny">${cap.land_types.slice(0, 3).map((l) => `${escapeHtml(l.name)} ${Math.round(l.share_pct)}%`).join(" · ")}</div></dd>` : ""}
      <dt>Last 12 months</dt><dd>${h.grazing_days_365} grazing days · ${nf0.format(h.head_days_365)} head-days${area ? ` (${nf0.format(h.head_days_365 / area)} per ha)` : ""}</dd>
    </dl>
    <ul class="timeline">${items.map(({ s, r }) => s ? `
      <li class="graze${s.inferred ? " inferred" : ""}">
        <div class="when"><b>${nf0.format(s.head_in)} head</b> went in ${day(s.from)}${arrivalsText(s.arrivals)} – ${until(s.to)} <span class="muted">(${dur(s.days)})</span>${!s.arrivals?.length && s.head_max > s.head_in ? ` <span class="muted small">· up to ${nf0.format(s.head_max)} head</span>` : ""}${s.inferred ? ' <span class="chip inferred" title="Through a gate inferred from the pasture readings to have been open: likely, not recorded at the time">inferred gate</span>' : ""}</div>
        <div class="muted tiny">${s.mobs.map((m) => `<button class="linkbtn" data-mob="${m.id}">${escapeHtml(m.name)}</button>`).join(", ")}</div>
      </li>` : `
      <li class="rest"><span class="muted">Empty from ${day(r.from)} to ${until(r.to)} (${dur(r.days)})${r.from === data.records_begin ? " · records begin" : ""}</span></li>`).join("")}
    </ul>
    <p class="muted tiny">Records begin ${day(data.records_begin)}. Head-days use the head count, not weight: AgriWebb's movement report has no weights.</p>`;
  el.querySelectorAll("[data-mob]").forEach((b) => {
    b.onclick = () => {
      const id = Number(b.dataset.mob);
      if (mobById(id)) selectMob(id);
      else toast("That mob has since been sold or merged; its record is kept but is not in the current list.");
    };
  });
}

/* ------------------------------ who was here ------------------------------- */

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The mobs and the named animals in a paddock on the chosen day. */
async function loadWhoHere(f) {
  const input = $("#whoDate");
  const el = $("#whoHere");
  if (!input || !el) return;
  const run = async () => {
    let r;
    try {
      r = await get(`/api/paddocks/${f.id}/animals?date=${encodeURIComponent(input.value)}`);
    } catch {
      el.innerHTML = '<p class="muted small">Not available offline.</p>';
      return;
    }
    if (state.selectedId !== f.id) return;
    el.innerHTML = r.mobs.length ? `
      <p class="small">${nf0.format(r.head)} head in ${r.mobs.length} mob${r.mobs.length === 1 ? "" : "s"}; ${nf0.format(r.named)} of them known by tag.</p>
      ${r.mobs.map((m) => `<details><summary><button class="linkbtn" data-mob="${m.mob_id}">${escapeHtml(m.mob)}</button> · ${m.head} hd${m.owner ? ` <span class="chip owner">${escapeHtml(m.owner)}</span>` : ""}${m.inferred ? ' <span class="chip inferred">inferred gate</span>' : ""}
          <span class="muted tiny">${m.animals.length} known by tag${m.with ? ` · with ${m.with} other paddock${m.with === 1 ? "" : "s"} open` : ""}</span></summary>
        ${m.animals.length ? `<p class="small">${m.animals.slice(0, 400).map((a) => `<button class="linkbtn" data-animal="${a.id}">${escapeHtml(a.tag || (a.eid ? a.eid.replace(/^(\d{3})(\d+)$/, "$1 $2") : "#" + a.id))}</button>`).join(", ")}${m.animals.length > 400 ? " …" : ""}</p>` : '<p class="muted small">None of this mob known by tag.</p>'}
      </details>`).join("")}`
      : '<p class="muted small">No stock recorded here that day.</p>';
    el.querySelectorAll("[data-mob]").forEach((b) => { b.onclick = (e) => { e.preventDefault(); const id = Number(b.dataset.mob); if (mobById(id)) selectMob(id); }; });
    el.querySelectorAll("[data-animal]").forEach((b) => { b.onclick = () => selectAnimal(Number(b.dataset.animal)); });
  };
  input.onchange = run;
  run();
}
