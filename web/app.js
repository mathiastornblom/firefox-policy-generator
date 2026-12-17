"use strict";

// ---------- state ----------
const $ = (id) => document.getElementById(id);
const DOCS = "https://firefox-admin-docs.mozilla.org/reference/policies/";
const STORE = "ffpg-state-v1";
const CHANNELS = [
  ["firefox", "Firefox"],
  ["firefox_esr", "Firefox ESR"],
  ["firefox_enterprise", "Firefox Enterprise"],
];
let schema = null;
let defs = {};
let ready = false; // set once saved selections are restored, so startup doesn't overwrite them
let uid = 0;
const state = { channel: "firefox", version: "latest", category: "", sortAsc: true, step: 1 };
const policies = new Map(); // name -> policy
const compatRows = []; // { node, el } for version-dependent sub-fields

// ---------- schema helpers ----------
function resolve(node) {
  let n = node || {};
  for (let i = 0; i < 10 && n.$ref; i++) {
    const key = n.$ref.replace("#/definitions/", "");
    const { $ref, ...rest } = n;
    n = { ...(defs[key] || {}), ...rest };
  }
  return n;
}

const major = (v) => parseInt(String(v).split(".")[0], 10);

function supported(node) {
  const c = node && node["x-compatibility"];
  if (!c) return true;
  const ch = c[state.channel];
  if (!ch) return true;
  if (ch.version_added === false || ch.version_added == null) return false;
  if (state.version === "latest") return !ch.version_removed;
  const v = Number(state.version);
  if (ch.version_added !== true && major(ch.version_added) > v) return false;
  if (ch.version_removed && major(ch.version_removed) <= v) return false;
  return true;
}

function versionsFor(channel) {
  const set = new Set();
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    const ch = n["x-compatibility"] && n["x-compatibility"][channel];
    if (ch) {
      if (typeof ch.version_added === "string") set.add(major(ch.version_added));
      if (typeof ch.version_removed === "string") set.add(major(ch.version_removed));
    }
    for (const k of Object.keys(n)) if (k !== "x-compatibility" && k !== "examples") walk(n[k]);
  };
  walk(schema.properties);
  const list = [...set].filter((n) => !isNaN(n)).sort((a, b) => b - a);
  if (channel === "firefox_esr" || list.length === 0) return list;
  const out = [];
  for (let v = list[0]; v >= list[list.length - 1]; v--) out.push(v);
  return out;
}

function choicesOf(node) {
  if (Array.isArray(node.oneOf) && node.oneOf.length && node.oneOf.every((o) => "const" in o)) return node.oneOf;
  if (Array.isArray(node.enum)) return node.enum.map((e) => ({ const: e }));
  return null;
}

function compatNote(node) {
  const c = node && node["x-compatibility"];
  if (!c) return "";
  const notes = [c.notes, c[state.channel] && c[state.channel].notes].flat().filter(Boolean);
  return notes.join(" ").replaceAll("`", "");
}

const trimVer = (v) => String(v).replace(/(\.0)+$/, "");

function compatLines(node) {
  const c = node && node["x-compatibility"];
  if (!c) return ["All versions"];
  return CHANNELS.map(([key, label]) => {
    const ch = c[key];
    if (!ch || ch.version_added === false || ch.version_added == null) return `${label}: not supported`;
    if (ch.version_removed) return `${label}: ${trimVer(ch.version_added)} until ${trimVer(ch.version_removed)} (removed)`;
    return `${label}: ${ch.version_added === true ? "all versions" : trimVer(ch.version_added) + " and later"}`;
  });
}

// ---------- field builders ----------
// Every builder returns { el, get(errors, path), set(value) -> boolean }.

function buildField(rawNode, example, path, top) {
  const node = resolve(rawNode);
  const t = node.type;
  const choices = choicesOf(node);
  if (choices && (t === "string" || t === "number" || t === "integer" || !t)) return selectField(choices, example);
  if (t === "boolean") return boolField(example, top);
  if (t === "string") return textField(node, example);
  if (t === "integer" || t === "number") return numberField(t, example);
  if (t === "array") {
    const it = resolve(node.items);
    const itChoices = choicesOf(it);
    if (itChoices) return multiField(itChoices, example);
    if (["string", "integer", "number"].includes(it.type)) return listField(it, example);
  }
  if (t === "object" && node.properties && !node.patternProperties &&
      !(node.additionalProperties && typeof node.additionalProperties === "object")) {
    return objectField(node, example, path);
  }
  return jsonField(node, example);
}

function boolField(example, top) {
  const name = "b" + uid++;
  const box = document.createElement("div");
  box.className = top ? "radios" : "radios inline";
  const mk = (val, title, sub) => {
    const l = document.createElement("label");
    const r = document.createElement("input");
    r.type = "radio";
    r.name = name;
    r.value = String(val);
    const s = document.createElement("span");
    s.textContent = title;
    l.append(r, s);
    if (top) { const sm = document.createElement("small"); sm.textContent = sub; l.append(sm); }
    box.append(l);
    return r;
  };
  const on = mk(true, top ? "Enabled" : "true", "This setting will be set to true.");
  const off = mk(false, top ? "Disabled" : "false", "This setting will be set to false.");
  (example === false ? off : on).checked = true;
  return {
    el: box,
    bool: true,
    get: () => on.checked,
    set: (v) => { if (typeof v !== "boolean") return false; (v ? on : off).checked = true; return true; },
  };
}

function selectField(choices, example) {
  const sel = document.createElement("select");
  choices.forEach((c, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = c.title ? `${c.title} (${JSON.stringify(c.const)})` : String(c.const);
    if (c.description) o.title = c.description;
    sel.append(o);
  });
  const idx = choices.findIndex((c) => c.const === example);
  if (idx >= 0) sel.value = String(idx);
  const wrap = document.createElement("div");
  wrap.append(sel);
  return {
    el: wrap,
    choices,
    get: () => choices[Number(sel.value)].const,
    set: (v) => { const i = choices.findIndex((c) => c.const === v); if (i < 0) return false; sel.value = String(i); return true; },
  };
}

function textField(node, example) {
  const inp = document.createElement("input");
  inp.type = "text";
  if (typeof example === "string") inp.placeholder = example;
  else if (node.format === "moz-url") inp.placeholder = "https://…";
  const wrap = document.createElement("div");
  wrap.append(inp);
  return {
    el: wrap,
    get: () => inp.value,
    set: (v) => { if (typeof v !== "string") return false; inp.value = v; return true; },
  };
}

function numberField(t, example) {
  const inp = document.createElement("input");
  inp.type = "number";
  if (t === "integer") inp.step = "1";
  if (typeof example === "number") inp.placeholder = String(example);
  const wrap = document.createElement("div");
  wrap.append(inp);
  return {
    el: wrap,
    get: (errors, path) => {
      if (inp.value === "") { errors.push(`${path}: enter a number`); return undefined; }
      return Number(inp.value);
    },
    set: (v) => { if (typeof v !== "number") return false; inp.value = String(v); return true; },
  };
}

function listField(item, example) {
  const ta = document.createElement("textarea");
  ta.rows = 4;
  ta.placeholder = Array.isArray(example) && example.length ? example.join("\n") : "One value per line";
  const numeric = item.type === "integer" || item.type === "number";
  const box = document.createElement("div");
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "One value per line.";
  box.append(ta, hint);
  return {
    el: box,
    get: (errors, path) => {
      const lines = ta.value.split("\n").map((s) => s.trim()).filter(Boolean);
      if (!numeric) return lines;
      const nums = lines.map(Number);
      if (nums.some(isNaN)) { errors.push(`${path}: every line must be a number`); return undefined; }
      return nums;
    },
    set: (v) => { if (!Array.isArray(v) || v.some((x) => typeof x === "object")) return false; ta.value = v.join("\n"); return true; },
  };
}

function multiField(choices, example) {
  const box = document.createElement("div");
  box.className = "choices";
  const boxes = choices.map((c) => {
    const l = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    if (Array.isArray(example) && example.includes(c.const)) cb.checked = true;
    l.title = c.description || "";
    l.append(cb, document.createTextNode(c.title || String(c.const)));
    box.append(l);
    return cb;
  });
  return {
    el: box,
    get: () => choices.filter((_, i) => boxes[i].checked).map((c) => c.const),
    set: (v) => {
      if (!Array.isArray(v) || !v.every((x) => choices.some((c) => c.const === x))) return false;
      boxes.forEach((cb, i) => (cb.checked = v.includes(choices[i].const)));
      return true;
    },
  };
}

function jsonField(node, example) {
  const ta = document.createElement("textarea");
  const fallback = node.type === "array" ? [] : node.type === "boolean" ? true : node.type === "string" ? "" : {};
  const fit = () => (ta.rows = Math.min(22, Math.max(5, ta.value.split("\n").length + 1)));
  ta.value = JSON.stringify(example !== undefined ? example : fallback, null, 2);
  fit();
  const box = document.createElement("div");
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "JSON value. Prefilled with Mozilla's example; edit it to fit.";
  box.append(ta, hint);
  return {
    el: box,
    json: true,
    get: (errors, path) => {
      try { const v = JSON.parse(ta.value); ta.classList.remove("invalid"); return v; }
      catch (e) { ta.classList.add("invalid"); errors.push(`${path}: invalid JSON (${e.message})`); return undefined; }
    },
    set: (v) => { ta.value = JSON.stringify(v, null, 2); fit(); return true; },
  };
}

function objectField(node, example, path) {
  const box = document.createElement("div");
  box.className = "nested";
  const rows = {};
  for (const [key, raw] of Object.entries(node.properties)) {
    const sub = resolve(raw);
    const row = document.createElement("div");
    row.className = "field-row off";
    const label = document.createElement("label");
    label.className = "row-label";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    label.append(cb, document.createTextNode(key));
    const input = document.createElement("div");
    input.className = "row-input";
    const ex = example && typeof example === "object" ? example[key] : undefined;
    const field = buildField(raw, ex, `${path}.${key}`, false);
    input.append(field.el);
    row.append(label, input);
    const descText = [sub.description || sub.title, compatNote(sub)].filter(Boolean).join(" ");
    if (descText) {
      const d = document.createElement("p");
      d.className = "row-desc";
      d.textContent = descText;
      row.append(d);
    }
    const sync = () => row.classList.toggle("off", !cb.checked);
    cb.addEventListener("change", sync);
    // Typing into a sub-field ticks it automatically.
    const auto = () => { if (!cb.checked) { cb.checked = true; sync(); } };
    input.addEventListener("input", auto);
    input.addEventListener("change", auto);
    rows[key] = { cb, field, row, sync };
    compatRows.push({ node: sub, el: row });
    box.append(row);
  }
  return {
    el: box,
    get: (errors, p) => {
      const out = {};
      for (const [key, r] of Object.entries(rows)) {
        if (!r.cb.checked || r.row.hidden) continue;
        const v = r.field.get(errors, `${p}.${key}`);
        if (v !== undefined) out[key] = v;
      }
      return out;
    },
    set: (v) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      if (Object.keys(v).some((k) => !rows[k])) return false;
      for (const [key, r] of Object.entries(rows)) {
        const has = key in v;
        if (has && !r.field.set(v[key])) return false;
        r.cb.checked = has;
        r.sync();
      }
      return true;
    },
  };
}

// ---------- policies ----------
function buildPolicy(name, node) {
  const n = resolve(node);
  const example = Array.isArray(n.examples) ? n.examples[0] : undefined;
  const form = buildField(n, example, name, true);
  const raw = jsonField(n, example);
  const holder = document.createElement("div");
  if (!form.bool) {
    const lbl = document.createElement("span");
    lbl.className = "field-label";
    lbl.textContent = "Value:";
    holder.append(lbl);
  }
  const slot = document.createElement("div");
  slot.append(form.el);
  holder.append(slot);

  const p = {
    name, node: n, form, raw, holder, slot,
    enabled: false, rawMode: false, expanded: false, supported: true,
    isJsonOnly: !!form.json,
    category: n["x-category"] || "Other",
    haystack: (name + " " + (n.description || "") + " " + (n["x-category"] || "")).toLowerCase(),
    setRaw(on) {
      if (on === this.rawMode || this.isJsonOnly) return true;
      const errs = [];
      if (on) {
        const v = form.get(errs, name);
        if (v !== undefined) raw.set(v);
        slot.replaceChildren(raw.el);
      } else {
        const v = raw.get(errs, name);
        if (errs.length || !form.set(v)) return false;
        slot.replaceChildren(form.el);
      }
      this.rawMode = on;
      return true;
    },
    get(errors) { return (this.rawMode ? raw : form).get(errors, name); },
    set(v) {
      if (this.isJsonOnly) { form.set(v); return; }
      if (this.rawMode) { raw.set(v); return; }
      if (form.set(v)) return;
      raw.set(v);
      slot.replaceChildren(raw.el);
      this.rawMode = true;
    },
  };
  buildRow(p);
  return p;
}

function buildRow(p) {
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const tr = el("tr", "row");
  const tdC = el("td", "c-check");
  const cb = el("input");
  cb.type = "checkbox";
  cb.title = "Include this setting";
  tdC.append(cb);

  const tdE = el("td", "c-exp");
  const exp = el("button", "exp", "›");
  exp.type = "button";
  exp.title = "Show description";
  tdE.append(exp);

  const tdN = el("td", "c-name");
  tdN.title = p.name + (p.node.description ? " — " + p.node.description : "");
  const lock = el("span", "lock");
  lock.innerHTML = LOCK_SVG;
  lock.hidden = true;
  tdN.append(lock, document.createTextNode(p.name));
  if (p.node["x-restart-required"]) {
    const tag = el("span", "tag warn", "restart");
    tag.title = "Firefox must restart for this setting to apply";
    tdN.append(tag);
  }

  const tdV = el("td", "c-value");
  const tdA = el("td", "c-actions");
  const quick = el("button", "btn-link");
  quick.type = "button";
  const edit = el("button", "btn-link", "Edit");
  edit.type = "button";
  tdA.append(quick, edit);
  tr.append(tdC, tdE, tdN, tdV, tdA);

  const detail = el("tr", "detail");
  detail.hidden = true;
  const dtd = el("td");
  dtd.colSpan = 3;
  const dt = el("div", "detail-text");
  dtd.append(dt);
  detail.append(el("td"), el("td"), dtd);

  Object.assign(p, { tr, detail, cb, lock, nameCell: tdN, dt, valueCell: tdV, quick });
  tr.addEventListener("mouseenter", (e) => showLockTip(p, e));
  tr.addEventListener("mousemove", moveLockTip);
  tr.addEventListener("mouseleave", hideLockTip);

  cb.addEventListener("change", () => {
    if (cb.checked && lockHits(p).length) { cb.checked = false; return; }
    p.enabled = cb.checked;
    changed();
  });
  exp.addEventListener("click", () => {
    p.expanded = !p.expanded;
    exp.classList.toggle("open", p.expanded);
    if (p.expanded) fillDescription(dt, p, true);
    detail.hidden = !p.expanded;
  });
  tdN.addEventListener("dblclick", () => openEditor(p));
  edit.addEventListener("click", () => openEditor(p));
  quick.addEventListener("click", () => {
    // Boolean policies get a one-click Enable / Disable.
    const now = p.enabled && p.get([]) === true;
    p.set(!now);
    p.enabled = true;
    changed();
  });
}

function fillDescription(box, p, short) {
  box.replaceChildren();
  const add = (text, cls) => {
    const e = document.createElement("p");
    if (cls) e.className = cls;
    e.textContent = text;
    box.append(e);
  };
  add(p.node.description || "No description.");
  const note = compatNote(p.node);
  if (note) add(note, "muted");
  if (p.node["x-restart-required"]) add("Firefox must restart for this setting to apply.", "muted");
  const hits = lockHits(p);
  if (hits.length) add(lockMessage(hits), "msg warn");
  else if (p.node.locks) add("Has no effect when: " + p.node.locks.map(lockCondition).join(" · "), "muted");
  if (short) add("Applies to: " + compatLines(p.node).join(" · "), "muted");
  const link = document.createElement("a");
  link.href = DOCS + p.name.toLowerCase() + "/";
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "Mozilla documentation for " + p.name + " ↗";
  const lp = document.createElement("p");
  lp.append(link);
  box.append(lp);
}

function summarize(p) {
  if (!p.enabled) return { text: "Not configured", title: "" };
  const errs = [];
  const v = p.get(errs);
  if (errs.length) return { text: "Invalid value: " + errs[0], title: errs.join("\n") };
  let text;
  if (typeof v === "boolean") text = v ? "Enabled" : "Disabled";
  else if (typeof v === "string") {
    const c = p.form.choices && p.form.choices.find((x) => x.const === v);
    text = c && c.title ? c.title : v === "" ? "(empty)" : v;
  } else if (typeof v === "number") text = String(v);
  else if (Array.isArray(v)) text = v.every((x) => typeof x !== "object") ? v.join(", ") || "(empty list)" : `${v.length} entries`;
  else if (v && typeof v === "object") {
    const parts = Object.entries(v).map(([k, x]) => (x !== null && typeof x === "object" ? k : `${k}: ${x}`));
    text = parts.join(", ") || "(no options set)";
  } else text = JSON.stringify(v);
  return { text, title: JSON.stringify(v, null, 2) };
}

function refreshRow(p) {
  p.cb.checked = p.enabled;
  p.tr.classList.toggle("on", p.enabled);
  const s = summarize(p);
  p.valueCell.textContent = s.text;
  p.valueCell.title = s.title;
  const isBool = !!p.form.bool;
  p.quick.hidden = !isBool;
  if (isBool) p.quick.textContent = p.enabled && p.get([]) === true ? "Disable" : "Enable";
  // A setting that another selected setting switches off is greyed out and locked.
  // It can still be unticked or edited if it was selected before the conflict.
  const locked = lockHits(p).length > 0;
  const wasLocked = p.tr.classList.contains("locked");
  p.tr.classList.toggle("locked", locked);
  p.lock.hidden = !locked;
  p.cb.disabled = locked && !p.enabled;
  p.cb.title = locked && !p.enabled ? "Locked by a conflicting setting" : "Include this setting";
  if (locked) p.valueCell.title = "";
  p.nameCell.title = locked ? "" : p.name + (p.node.description ? " — " + p.node.description : "");
  if (p.expanded && locked !== wasLocked) fillDescription(p.dt, p, true);
}

// ---------- conflicts ----------
// The server reads from Mozilla's policy reference which settings make others
// have no effect (node.locks). A lock is active when the winning setting is
// selected and, for value rules, has that value.
const LOCK_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M8 1a3.5 3.5 0 0 0-3.5 3.5V7H4a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-.5V4.5A3.5 3.5 0 0 0 8 1Zm-2 3.5a2 2 0 1 1 4 0V7H6V4.5Z"/></svg>';

function lockHits(p) {
  if (!p.node.locks) return [];
  return p.node.locks.filter((l) => {
    const c = policies.get(l.by);
    if (!c || !c.enabled || !c.supported) return false;
    if (l.when === "set") return true;
    const errs = [];
    const v = c.get(errs);
    return !errs.length && JSON.stringify(v) === JSON.stringify(l.value);
  });
}

function lockCondition(l) {
  if (l.when === "set") return `${l.by} is set`;
  const c = policies.get(l.by);
  const text = c ? summarize({ enabled: true, form: c.form, get: () => l.value }).text : JSON.stringify(l.value);
  return `${l.by} is ${text}`;
}

function lockMessage(hits) {
  return `No effect: ${hits.map(lockCondition).join(" and ")}, so Firefox ignores this setting.`;
}

let lockTip = null;
function showLockTip(p, e) {
  const hits = lockHits(p);
  if (!hits.length) return;
  if (!lockTip) { lockTip = el("div", "lock-tip"); lockTip.setAttribute("role", "tooltip"); document.body.append(lockTip); }
  lockTip.replaceChildren(el("strong", null, lockMessage(hits)));
  for (const h of hits) lockTip.append(el("p", null, h.reason));
  lockTip.hidden = false;
  moveLockTip(e);
}
function moveLockTip(e) {
  if (!lockTip || lockTip.hidden) return;
  const pad = 14, w = lockTip.offsetWidth, h = lockTip.offsetHeight;
  const x = Math.min(e.clientX + pad, window.innerWidth - w - 8);
  const y = e.clientY + pad + h > window.innerHeight ? e.clientY - h - pad : e.clientY + pad;
  lockTip.style.left = `${Math.max(8, x)}px`;
  lockTip.style.top = `${Math.max(8, y)}px`;
}
function hideLockTip() { if (lockTip) lockTip.hidden = true; }

// ---------- filtering & table ----------
function applyVersion() {
  for (const p of policies.values()) p.supported = supported(p.node);
  for (const r of compatRows) r.el.hidden = !supported(r.node);
  $("subtitle").textContent = `${channelLabel()} ${versionLabel()}`;
  renderTable();
}

function visiblePolicies() {
  const terms = $("search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const onlySel = $("onlySelected").checked;
  const list = [...policies.values()].filter((p) =>
    p.supported &&
    (!onlySel || p.enabled) &&
    (!state.category || p.category === state.category) &&
    terms.every((t) => p.haystack.includes(t)));
  list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) * (state.sortAsc ? 1 : -1));
  return list;
}

function renderTable() {
  const list = visiblePolicies();
  const frag = document.createDocumentFragment();
  for (const p of list) { refreshRow(p); frag.append(p.tr, p.detail); }
  $("rows").replaceChildren(frag);
  $("emptyMsg").hidden = list.length > 0;
  renderCounts();
}

function renderCounts() {
  const sel = [...policies.values()].filter((p) => p.enabled);
  $("selCount").textContent = `${sel.length} selected`;
  $("nextBtn").disabled = sel.length === 0;
  const counts = {};
  for (const p of sel) counts[p.category] = (counts[p.category] || 0) + 1;
  const cats = [...new Set([...policies.values()].filter((p) => p.supported).map((p) => p.category))].sort();
  const items = [["", "All Settings", 0], ...cats.map((c) => [c, c, counts[c] || 0])];
  $("categories").replaceChildren(...items.map(([key, label, n]) => {
    const li = document.createElement("li");
    li.className = key === state.category ? "active" : "";
    const span = document.createElement("span");
    span.textContent = label;
    li.append(span);
    if (n) { const c = document.createElement("span"); c.className = "count"; c.textContent = n; li.append(c); }
    li.addEventListener("click", () => { state.category = key; renderTable(); });
    return li;
  }));
}

// Something about the selection or a value changed.
function changed() {
  renderTable();
  if (state.step === 2) renderSummary();
  save();
}

const channelLabel = () => $("channel").selectedOptions[0].textContent;
const versionLabel = () => (state.version === "latest" ? "(latest)" : state.version);

// ---------- edit panel ----------
let editing = null;

function openEditor(p) {
  editing = { p, wasEnabled: p.enabled, before: p.enabled ? p.get([]) : undefined, wasRaw: p.rawMode };
  $("edName").textContent = p.name;
  $("edValue").replaceChildren(p.holder);
  $("edDefault").checked = false;
  $("edValue").classList.remove("off");
  $("edRaw").hidden = p.isJsonOnly;
  $("edRaw").textContent = p.rawMode ? "Use form" : "Edit as JSON";
  fillDescription($("edDesc"), p, false);
  $("edCompat").replaceChildren(...compatLines(p.node).map((t) => { const e = document.createElement("p"); e.textContent = t; return e; }));
  if ($("edError")) $("edError").remove();
  $("editor").hidden = false;
  const first = p.holder.querySelector("input, select, textarea");
  if (first) first.focus();
}

function closeEditor() {
  $("editor").hidden = true;
  editing = null;
}

function editorError(text) {
  let e = $("edError");
  if (!e) {
    e = document.createElement("p");
    e.id = "edError";
    e.className = "msg error";
    $("edValue").after(e);
  }
  e.textContent = text;
}

function saveEditor() {
  const p = editing.p;
  if ($("edDefault").checked) {
    p.enabled = false;
  } else {
    const errs = [];
    p.get(errs);
    if (errs.length) { editorError(errs.join(" · ")); return; }
    p.enabled = true;
  }
  closeEditor();
  changed();
}

function cancelEditor() {
  const { p, wasEnabled, before, wasRaw } = editing;
  if (wasEnabled && before !== undefined) {
    if (p.rawMode !== wasRaw) p.setRaw(wasRaw);
    p.set(before);
  }
  closeEditor();
  changed();
}

// ---------- summary & output ----------
function buildOutput() {
  const errors = [];
  const warnings = [];
  const out = {};
  const names = [...policies.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const p = policies.get(name);
    if (!p.enabled) continue;
    if (!p.supported) { warnings.push(name); continue; }
    const v = p.get(errors);
    if (v !== undefined) out[name] = v;
  }
  return { out, errors, warnings };
}

function outputText() {
  const { out, errors, warnings } = buildOutput();
  const doc = $("format").value === "standard" ? { policies: out } : out;
  return { text: JSON.stringify(doc, null, 2) + "\n", out, errors, warnings };
}

function renderSummary() {
  const { text, out, errors, warnings } = outputText();
  const rows = [...policies.values()].filter((p) => p.enabled && p.supported)
    .sort((a, b) => a.name.localeCompare(b.name));
  $("summaryRows").replaceChildren(...rows.map((p) => {
    const tr = document.createElement("tr");
    tr.className = "row";
    const n = document.createElement("td");
    n.className = "c-name";
    n.textContent = p.name;
    if (lockHits(p).length) {
      tr.classList.add("locked");
      const lk = el("span", "lock");
      lk.innerHTML = LOCK_SVG;
      n.prepend(lk);
      n.append(el("span", "tag warn", "no effect"));
      tr.addEventListener("mouseenter", (e) => showLockTip(p, e));
      tr.addEventListener("mousemove", moveLockTip);
      tr.addEventListener("mouseleave", hideLockTip);
    }
    const v = document.createElement("td");
    v.className = "c-value";
    const s = summarize(p);
    v.textContent = s.text;
    v.title = s.title;
    const a = document.createElement("td");
    a.className = "c-actions";
    const e = document.createElement("button");
    e.className = "btn-link"; e.type = "button"; e.textContent = "Edit";
    e.addEventListener("click", () => openEditor(p));
    const r = document.createElement("button");
    r.className = "btn-link"; r.type = "button"; r.textContent = "Remove";
    r.addEventListener("click", () => { p.enabled = false; changed(); });
    a.append(e, r);
    tr.append(n, v, a);
    return tr;
  }));
  $("summaryEmpty").hidden = rows.length > 0;
  $("preview").textContent = text;
  const msgs = errors.map((t) => ({ level: "error", text: t }));
  const locked = rows.filter((p) => lockHits(p).length);
  if (locked.length) msgs.push({ level: "warn", text: `${locked.length} selected setting(s) have no effect because another selected setting overrides them: ${locked.map((p) => `${p.name} (by ${lockHits(p).map((h) => h.by).join(", ")})`).join(", ")}. Firefox ignores them; remove them or change the other setting.` });
  if (warnings.length) msgs.push({ level: "warn", text: `Selected but not available in ${channelLabel()} ${versionLabel()}, so left out: ${warnings.join(", ")}` });
  msgs.push({ level: "ok", text: `${Object.keys(out).length} settings in the file.` });
  showMessages(msgs);
}

function showMessages(list) {
  $("messages").replaceChildren(...list.map((m) => {
    const p = document.createElement("p");
    p.className = "msg " + m.level;
    p.textContent = m.text;
    return p;
  }));
}

function goStep(n) {
  state.step = n;
  $("step1").hidden = n !== 1;
  $("step2").hidden = n !== 2;
  $("foot1").hidden = n !== 1;
  $("foot2").hidden = n !== 2;
  document.querySelectorAll(".step").forEach((b) => {
    const s = Number(b.dataset.step);
    b.classList.toggle("active", s === n);
    b.classList.toggle("done", s < n);
  });
  if (n === 2) renderSummary();
}

// ---------- import / persistence ----------
function importPolicies(obj, { quiet = false } = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("The file is not a JSON object.");
  const data = obj.policies && typeof obj.policies === "object" && !Array.isArray(obj.policies) ? obj.policies : obj;
  const unknown = [];
  let count = 0;
  for (const p of policies.values()) p.enabled = false;
  for (const [name, value] of Object.entries(data)) {
    const p = policies.get(name);
    if (!p) { unknown.push(name); continue; }
    p.set(value);
    p.enabled = true;
    count++;
  }
  if (!quiet) {
    $("onlySelected").checked = true;
    state.category = "";
  }
  changed();
  if (!quiet) {
    const unsupported = [...policies.values()].filter((p) => p.enabled && !p.supported).map((p) => p.name);
    const lines = [`Imported ${count} settings.`];
    if (unknown.length) lines.push(`Not in Mozilla's reference, skipped: ${unknown.join(", ")}.`);
    if (unsupported.length) lines.push(`Not available in ${channelLabel()} ${versionLabel()} (pick another version to see them): ${unsupported.join(", ")}.`);
    alert(lines.join("\n\n"));
  }
}

function save() {
  if (!ready) return;
  try {
    const { out } = buildOutput();
    localStorage.setItem(STORE, JSON.stringify({
      channel: state.channel, version: state.version,
      format: $("format").value, filename: $("filename").value, policies: out,
    }));
  } catch (_) { /* storage may be unavailable */ }
}

// ---------- setup ----------
function fillVersions(keep) {
  const sel = $("version");
  sel.replaceChildren(new Option("Latest", "latest"));
  for (const v of versionsFor(state.channel)) sel.append(new Option(String(v), String(v)));
  sel.value = [...sel.options].some((o) => o.value === String(keep)) ? String(keep) : "latest";
  state.version = sel.value;
}

// ---------- download status ----------
let pollTimer = null;

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const kb = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.round(n / 1e3) + " kB");
const hostOf = (u) => { try { return new URL(u).host; } catch (_) { return u; } };

function showBanner(kind, build) {
  const b = $("dlBanner");
  b.className = "banner " + kind;
  b.replaceChildren();
  build(b);
  b.hidden = false;
}

function renderStatus(s) {
  if (s.state === "downloading" || s.state === "idle") {
    showBanner("info", (box) => {
      const t = el("div", "b-text");
      t.append(el("span", "b-title", `Downloading the latest policy reference from ${hostOf(s.url || "")}…`));
      const parts = [];
      if (s.bytes) parts.push(kb(s.bytes));
      if (s.elapsed >= 1) parts.push(`${Math.round(s.elapsed)} s`);
      if (parts.length) t.append(document.createTextNode(" " + parts.join(", ")));
      if (s.elapsed > 12) t.append(el("div", "muted small", "This is taking longer than usual. If a firewall silently blocks the download, the built-in copy is used after the time-out."));
      box.append(el("div", "spinner"), t);
    });
    return;
  }
  if (s.state === "live") { $("dlBanner").hidden = true; return; }
  // state === "embedded"
  if (s.offline) {
    showBanner("info", (box) => {
      box.append(el("span", "b-icon", "ⓘ"), el("div", "b-text", `Offline mode (-offline): using the built-in policy reference (${s.policies} policies). Start without -offline to get the newest policies.`));
    });
    return;
  }
  showBanner("warn", (box) => {
    const t = el("div", "b-text");
    t.append(el("div", "b-title", "Could not download the latest policy reference."));
    t.append(el("div", null, s.reason || "The download failed."));
    t.append(el("div", null, `Using the copy built into this program instead (${s.policies} policies). Policies Mozilla added after this program was built are missing.`));
    const d = el("details");
    d.append(el("summary", null, "Details and how to fix it"));
    const ul = el("ul");
    const li1 = el("li", null, "Allow HTTPS access to ");
    li1.append(el("code", null, s.url), document.createTextNode(" in the firewall or proxy."));
    const li2 = el("li", null, "Behind a proxy, start the program with the ");
    li2.append(el("code", null, "HTTPS_PROXY"), document.createTextNode(" environment variable set, for example "), el("code", null, "HTTPS_PROXY=http://proxy.example:8080"), document.createTextNode("."));
    const li3 = el("li", null, "Or download the latest release of this program, which has a newer built-in copy.");
    ul.append(li1, li2, li3);
    d.append(ul);
    if (s.detail) { const p = el("p", "muted small", "Error: "); p.append(el("code", null, s.detail)); d.append(p); }
    t.append(d);
    const retry = el("button", "btn-outline btn-small", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => $("refreshSchema").click());
    box.append(el("span", "b-icon", "⚠"), t, retry);
  });
}

async function pollStatus() {
  clearTimeout(pollTimer);
  try {
    const s = await (await fetch("/api/status")).json();
    renderStatus(s);
    if (s.state === "downloading" || s.state === "idle") pollTimer = setTimeout(pollStatus, 400);
  } catch (_) {
    pollTimer = setTimeout(pollStatus, 1000);
  }
}

async function loadSchema(refresh) {
  $("schemaInfo").textContent = refresh ? "Downloading policy reference…" : "Loading policy reference…";
  const req = fetch("/api/schema" + (refresh ? "?refresh=1" : ""));
  setTimeout(pollStatus, 50);
  const res = await req;
  await pollStatus();
  if (!res.ok) throw new Error(await res.text());
  const source = res.headers.get("X-Schema-Source");
  const commit = res.headers.get("X-Schema-Commit");
  const err = res.headers.get("X-Schema-Error");
  const data = await res.json();
  let info = source === "live"
    ? `Live reference from Mozilla${commit ? " (" + commit.slice(0, 7) + ")" : ""}`
    : "Built-in copy of the reference";
  if (err) info += " · download failed, see the message above";
  info += ` · ${Object.keys(data.properties).length} policies`;
  $("schemaInfo").textContent = info;
  $("schemaInfo").title = info;
  return data;
}

function render(data) {
  let previous = null;
  if (policies.size) previous = buildOutput().out;
  schema = data;
  defs = data.definitions || {};
  policies.clear();
  compatRows.length = 0;
  for (const name of Object.keys(data.properties)) policies.set(name, buildPolicy(name, data.properties[name]));
  fillVersions(state.version);
  applyVersion();
  if (previous) importPolicies(previous, { quiet: true });
}

function download() {
  const { text } = outputText();
  let name = $("filename").value.trim() || "firefox-policies.json";
  if (!name.toLowerCase().endsWith(".json")) name += ".json";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importFile(file) {
  try { importPolicies(JSON.parse(await file.text())); }
  catch (err) { alert(`Could not import ${file.name}: ${err.message}`); }
}

function wire() {
  $("channel").addEventListener("change", () => {
    state.channel = $("channel").value;
    fillVersions(state.version);
    applyVersion();
    save();
  });
  $("version").addEventListener("change", () => { state.version = $("version").value; applyVersion(); save(); });
  $("search").addEventListener("input", renderTable);
  $("onlySelected").addEventListener("change", renderTable);
  $("sortBtn").addEventListener("click", () => {
    state.sortAsc = !state.sortAsc;
    $("sortIcon").textContent = state.sortAsc ? "↑" : "↓";
    renderTable();
  });
  $("format").addEventListener("change", () => { renderSummary(); save(); });
  $("filename").addEventListener("change", save);
  $("nextBtn").addEventListener("click", () => goStep(2));
  $("backBtn").addEventListener("click", () => goStep(1));
  document.querySelectorAll(".step").forEach((b) => b.addEventListener("click", () => goStep(Number(b.dataset.step))));
  $("downloadBtn").addEventListener("click", download);
  $("copyBtn").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(outputText().text); showMessages([{ level: "ok", text: "Copied to the clipboard." }]); }
    catch (e) { showMessages([{ level: "error", text: "Could not copy: " + e.message }]); }
  });
  $("clearAll").addEventListener("click", () => {
    if (!confirm("Clear every selected setting?")) return;
    for (const p of policies.values()) p.enabled = false;
    changed();
  });
  $("importBtn").addEventListener("click", () => $("importFile").click());
  $("importFile").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (file) importFile(file);
  });
  $("refreshSchema").addEventListener("click", async () => {
    try { render(await loadSchema(true)); }
    catch (e) { $("schemaInfo").textContent = "Could not load the reference: " + e.message; }
  });

  // Edit panel
  $("edSave").addEventListener("click", saveEditor);
  $("edCancel").addEventListener("click", cancelEditor);
  $("edClose").addEventListener("click", cancelEditor);
  $("editor").addEventListener("click", (e) => { if (e.target === $("editor")) cancelEditor(); });
  $("edDefault").addEventListener("change", () => $("edValue").classList.toggle("off", $("edDefault").checked));
  $("edRaw").addEventListener("click", () => {
    const p = editing.p;
    if (!p.setRaw(!p.rawMode)) { editorError("This value can't be shown in the form, so it stays as JSON."); return; }
    $("edRaw").textContent = p.rawMode ? "Use form" : "Edit as JSON";
  });

  // Drag and drop a policy file anywhere to import it.
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) importFile(file);
  });

  document.addEventListener("keydown", (e) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (!$("editor").hidden) {
      if (e.key === "Escape") cancelEditor();
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveEditor();
      return;
    }
    if (e.key === "/" && !typing) { e.preventDefault(); $("search").focus(); }
    if (e.key === "Escape" && document.activeElement === $("search")) { $("search").value = ""; renderTable(); }
  });
}

(async function main() {
  wire();
  try {
    const data = await loadSchema(false);
    schema = data;
    defs = data.definitions || {};
    const saved = JSON.parse(localStorage.getItem(STORE) || "null") || {};
    if (saved.channel) { state.channel = saved.channel; $("channel").value = saved.channel; }
    if (saved.version) state.version = saved.version;
    if (saved.format) $("format").value = saved.format;
    if (saved.filename) $("filename").value = saved.filename;
    render(data);
    if (saved.policies && Object.keys(saved.policies).length) importPolicies(saved.policies, { quiet: true });
    ready = true;
    save();
  } catch (e) {
    $("schemaInfo").textContent = "Could not load the policy reference: " + e.message;
  }
})();
