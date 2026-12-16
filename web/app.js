"use strict";

// ---------- state ----------
const $ = (id) => document.getElementById(id);
const DOCS = "https://firefox-admin-docs.mozilla.org/reference/policies/";
const STORE = "ffpg-state-v1";
let schema = null;
let ready = false; // set once saved selections are restored, so startup doesn't overwrite them
let defs = {};
const state = { channel: "firefox", version: "latest" };
const policies = new Map(); // name -> policy editor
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

// ---------- field builders ----------
// Every builder returns { el, get(errors, path), set(value) -> boolean }.
// get returns undefined when nothing should be written.

function buildField(rawNode, example, path) {
  const node = resolve(rawNode);
  const t = node.type;
  const choices = choicesOf(node);
  if (choices && (t === "string" || t === "number" || t === "integer" || !t)) return selectField(choices, example);
  if (t === "boolean") return boolField(example);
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

function boolField(example) {
  const wrap = document.createElement("label");
  wrap.className = "bool";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = example === undefined ? true : !!example;
  const txt = document.createElement("span");
  const sync = () => (txt.textContent = cb.checked ? "true" : "false");
  cb.addEventListener("change", sync);
  sync();
  wrap.append(cb, txt);
  return {
    el: wrap,
    get: () => cb.checked,
    set: (v) => { if (typeof v !== "boolean") return false; cb.checked = v; sync(); return true; },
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
  return {
    el: sel,
    get: () => choices[Number(sel.value)].const,
    set: (v) => { const i = choices.findIndex((c) => c.const === v); if (i < 0) return false; sel.value = String(i); return true; },
  };
}

function textField(node, example) {
  const inp = document.createElement("input");
  inp.type = "text";
  if (typeof example === "string") inp.placeholder = example;
  else if (node.format === "moz-url") inp.placeholder = "https://…";
  return {
    el: inp,
    get: () => inp.value,
    set: (v) => { if (typeof v !== "string") return false; inp.value = v; return true; },
  };
}

function numberField(t, example) {
  const inp = document.createElement("input");
  inp.type = "number";
  if (t === "integer") inp.step = "1";
  if (typeof example === "number") inp.placeholder = String(example);
  return {
    el: inp,
    get: (errors, path) => {
      if (inp.value === "") { errors.push(`${path}: enter a number`); return undefined; }
      return Number(inp.value);
    },
    set: (v) => { if (typeof v !== "number") return false; inp.value = String(v); return true; },
  };
}

function listField(item, example) {
  const ta = document.createElement("textarea");
  ta.rows = 3;
  ta.placeholder = Array.isArray(example) && example.length ? example.join("\n") : "One value per line";
  const numeric = item.type === "integer" || item.type === "number";
  const box = document.createElement("div");
  const hint = document.createElement("p");
  hint.className = "hint muted";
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
    l.append(cb, document.createTextNode(c.title ? `${c.title}` : String(c.const)));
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
  ta.value = JSON.stringify(example !== undefined ? example : fallback, null, 2);
  ta.rows = Math.min(16, Math.max(4, ta.value.split("\n").length + 1));
  const box = document.createElement("div");
  const hint = document.createElement("p");
  hint.className = "hint muted";
  hint.textContent = "JSON value. Prefilled with Mozilla's example; edit it to fit.";
  box.append(ta, hint);
  return {
    el: box,
    textarea: ta,
    get: (errors, path) => {
      try { const v = JSON.parse(ta.value); ta.classList.remove("invalid"); return v; }
      catch (e) { ta.classList.add("invalid"); errors.push(`${path}: invalid JSON (${e.message})`); return undefined; }
    },
    set: (v) => { ta.value = JSON.stringify(v, null, 2); ta.rows = Math.min(16, Math.max(4, ta.value.split("\n").length + 1)); return true; },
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
    const field = buildField(raw, ex, `${path}.${key}`);
    input.append(field.el);
    row.append(label, input);
    const descText = [sub.description || sub.title, compatNote(sub)].filter(Boolean).join(" ");
    if (descText) {
      const d = document.createElement("p");
      d.className = "row-desc muted";
      d.textContent = descText;
      row.append(d);
    }
    const sync = () => row.classList.toggle("off", !cb.checked);
    cb.addEventListener("change", sync);
    // Typing into a sub-field ticks it automatically.
    input.addEventListener("input", () => { if (!cb.checked) { cb.checked = true; sync(); } });
    input.addEventListener("change", () => { if (!cb.checked) { cb.checked = true; sync(); } });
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

// ---------- policy cards ----------
function buildPolicy(name, node) {
  const n = resolve(node);
  const card = document.getElementById("policyTpl").content.firstElementChild.cloneNode(true);
  const enable = card.querySelector(".enable");
  const body = card.querySelector(".policy-body");
  const rawToggle = card.querySelector(".rawToggle");
  card.querySelector(".name").textContent = name;
  card.querySelector(".category").textContent = n["x-category"] || "Other";
  card.querySelector(".restart").hidden = !n["x-restart-required"];
  card.querySelector(".desc").textContent = n.description || "";
  const docs = card.querySelector(".docs");
  docs.href = DOCS + name.toLowerCase() + "/";

  const example = Array.isArray(n.examples) ? n.examples[0] : undefined;
  const form = buildField(n, example, name);
  const raw = jsonField(n, example);
  body.append(form.el);
  const isJsonOnly = !!form.textarea;
  rawToggle.hidden = true;

  const p = {
    name, node: n, card, enable, form, raw, rawMode: false,
    haystack: (name + " " + (n.description || "") + " " + (n["x-category"] || "")).toLowerCase(),
    category: n["x-category"] || "Other",
    setRaw(on) {
      if (on === this.rawMode || isJsonOnly) return;
      if (on) {
        const errs = [];
        const v = form.get(errs, name);
        if (v !== undefined) raw.set(v);
        body.replaceChildren(raw.el);
        rawToggle.textContent = "Use form";
      } else {
        const errs = [];
        const v = raw.get(errs, name);
        if (errs.length || !form.set(v)) {
          showMessages([{ level: "warn", text: `${name}: this value can't be shown in the form, so it stays as JSON.` }]);
          return;
        }
        body.replaceChildren(form.el);
        rawToggle.textContent = "Edit as JSON";
      }
      this.rawMode = on;
    },
    get(errors) { return (this.rawMode ? raw : form).get(errors, name); },
    set(v) {
      if (!isJsonOnly && !this.rawMode && form.set(v)) return;
      if (isJsonOnly) { form.set(v); return; }
      raw.set(v);
      if (!this.rawMode) { body.replaceChildren(raw.el); rawToggle.textContent = "Use form"; this.rawMode = true; }
    },
    setEnabled(on) {
      enable.checked = on;
      card.classList.toggle("on", on);
      body.hidden = !on;
      rawToggle.hidden = isJsonOnly || !on;
    },
  };

  enable.addEventListener("change", () => { p.setEnabled(enable.checked); applyFilters(); update(); });
  rawToggle.addEventListener("click", () => { p.setRaw(!p.rawMode); update(); });
  card.addEventListener("input", update);
  card.addEventListener("change", update);
  return p;
}

// ---------- filtering ----------
function applyVersion() {
  for (const p of policies.values()) {
    p.supported = supported(p.node);
    const notes = p.card.querySelector(".notes");
    const note = compatNote(p.node);
    notes.textContent = note;
    notes.hidden = !note;
  }
  for (const r of compatRows) r.el.hidden = !supported(r.node);
  applyFilters();
  update();
}

function applyFilters() {
  const q = $("search").value.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  const cat = $("category").value;
  const onlySel = $("onlySelected").checked;
  let shown = 0, total = 0;
  for (const p of policies.values()) {
    let vis = p.supported;
    if (vis) total++;
    if (vis && onlySel && !p.enable.checked) vis = false;
    if (vis && cat && p.category !== cat) vis = false;
    if (vis && terms.length && !terms.every((t) => p.haystack.includes(t))) vis = false;
    p.card.hidden = !vis;
    if (vis) shown++;
  }
  const selected = [...policies.values()].filter((p) => p.enable.checked).length;
  $("listSummary").textContent =
    `Showing ${shown} of ${total} policies available in ${channelLabel()} ${versionLabel()}. ${selected} ticked.`;
}

const channelLabel = () => $("channel").selectedOptions[0].textContent;
const versionLabel = () => (state.version === "latest" ? "(latest)" : state.version);

// ---------- output ----------
function buildOutput() {
  const errors = [];
  const warnings = [];
  const out = {};
  const names = [...policies.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const p = policies.get(name);
    if (!p.enable.checked) continue;
    if (!p.supported) { warnings.push(name); continue; }
    const v = p.get(errors);
    if (v !== undefined) out[name] = v;
  }
  return { out, errors, warnings };
}

function update() {
  if (!schema) return;
  const { out, errors, warnings } = buildOutput();
  const doc = $("format").value === "standard" ? { policies: out } : out;
  const text = JSON.stringify(doc, null, 2) + "\n";
  $("preview").textContent = text;
  const msgs = [];
  for (const e of errors) msgs.push({ level: "error", text: e });
  if (warnings.length) {
    msgs.push({ level: "warn", text: `Ticked but not available in ${channelLabel()} ${versionLabel()}, so left out: ${warnings.join(", ")}` });
  }
  msgs.push({ level: "ok", text: `${Object.keys(out).length} policies in the file.` });
  showMessages(msgs);
  save();
  return text;
}

function showMessages(list) {
  const box = $("messages");
  box.replaceChildren(...list.map((m) => {
    const p = document.createElement("p");
    p.className = "msg " + m.level;
    p.textContent = m.text;
    return p;
  }));
}

// ---------- import / persistence ----------
function importPolicies(obj, { quiet = false } = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("The file is not a JSON object.");
  const data = obj.policies && typeof obj.policies === "object" && !Array.isArray(obj.policies) ? obj.policies : obj;
  const unknown = [];
  let count = 0;
  for (const p of policies.values()) p.setEnabled(false);
  for (const [name, value] of Object.entries(data)) {
    const p = policies.get(name);
    if (!p) { unknown.push(name); continue; }
    p.set(value);
    p.setEnabled(true);
    count++;
  }
  applyFilters();
  update();
  if (!quiet) {
    const msgs = [{ level: "ok", text: `Imported ${count} policies.` }];
    if (unknown.length) msgs.unshift({ level: "warn", text: `Not in Mozilla's reference, skipped: ${unknown.join(", ")}` });
    const unsupported = [...policies.values()].filter((p) => p.enable.checked && !p.supported).map((p) => p.name);
    if (unsupported.length) msgs.unshift({ level: "warn", text: `Imported but not available in ${channelLabel()} ${versionLabel()}: ${unsupported.join(", ")}` });
    showMessages(msgs);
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

function restore() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || "null");
    if (!s) return;
    if (s.format) $("format").value = s.format;
    if (s.filename) $("filename").value = s.filename;
    if (s.channel) { state.channel = s.channel; $("channel").value = s.channel; }
    fillVersions(s.version);
    if (s.policies && Object.keys(s.policies).length) importPolicies(s.policies, { quiet: true });
  } catch (_) { /* ignore broken saved state */ }
}

// ---------- setup ----------
function fillVersions(keep) {
  const sel = $("version");
  sel.replaceChildren();
  const latest = document.createElement("option");
  latest.value = "latest";
  latest.textContent = "Latest";
  sel.append(latest);
  for (const v of versionsFor(state.channel)) {
    const o = document.createElement("option");
    o.value = String(v);
    o.textContent = String(v);
    sel.append(o);
  }
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "latest";
  state.version = sel.value;
}

async function loadSchema(refresh) {
  $("schemaInfo").textContent = "Loading policy reference…";
  const res = await fetch("/api/schema" + (refresh ? "?refresh=1" : ""));
  const source = res.headers.get("X-Schema-Source");
  const commit = res.headers.get("X-Schema-Commit");
  const err = res.headers.get("X-Schema-Error");
  const data = await res.json();
  let info = source === "live"
    ? `Live reference from Mozilla${commit ? " (Firefox source " + commit.slice(0, 7) + ")" : ""}`
    : "Built-in copy of the reference (offline)";
  if (err) info += ` · could not download the latest: ${err}`;
  info += ` · ${Object.keys(data.properties).length} policies`;
  $("schemaInfo").textContent = info;
  return data;
}

function render(data) {
  // Keep what is ticked when the schema is reloaded.
  let previous = null;
  if (policies.size) previous = buildOutput().out;
  schema = data;
  defs = data.definitions || {};
  policies.clear();
  compatRows.length = 0;
  const list = $("policies");
  list.replaceChildren();
  const cats = new Set();
  const names = Object.keys(data.properties).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  for (const name of names) {
    const p = buildPolicy(name, data.properties[name]);
    policies.set(name, p);
    cats.add(p.category);
    list.append(p.card);
  }
  const catSel = $("category");
  const keepCat = catSel.value;
  catSel.replaceChildren(new Option("All", ""));
  for (const c of [...cats].sort()) catSel.append(new Option(c, c));
  catSel.value = keepCat;
  fillVersions(state.version);
  applyVersion();
  if (previous) importPolicies(previous, { quiet: true });
}

function download() {
  const text = update();
  if (text === undefined) return;
  let name = $("filename").value.trim() || "firefox-policies.json";
  if (!name.toLowerCase().endsWith(".json")) name += ".json";
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function wire() {
  $("channel").addEventListener("change", () => {
    state.channel = $("channel").value;
    fillVersions(state.version);
    applyVersion();
  });
  $("version").addEventListener("change", () => { state.version = $("version").value; applyVersion(); });
  $("search").addEventListener("input", applyFilters);
  $("category").addEventListener("change", applyFilters);
  $("onlySelected").addEventListener("change", applyFilters);
  $("format").addEventListener("change", update);
  $("filename").addEventListener("change", save);
  $("download").addEventListener("click", download);
  $("copy").addEventListener("click", async () => {
    const text = update();
    try { await navigator.clipboard.writeText(text); showMessages([{ level: "ok", text: "Copied to the clipboard." }]); }
    catch (e) { showMessages([{ level: "error", text: "Could not copy: " + e.message }]); }
  });
  $("importBtn").addEventListener("click", () => $("importFile").click());
  $("importFile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try { importPolicies(JSON.parse(await file.text())); }
    catch (err) { showMessages([{ level: "error", text: `Could not import ${file.name}: ${err.message}` }]); }
  });
  $("clearAll").addEventListener("click", () => {
    if (!confirm("Untick every policy?")) return;
    for (const p of policies.values()) p.setEnabled(false);
    applyFilters();
    update();
  });
  $("refreshSchema").addEventListener("click", async () => {
    try { render(await loadSchema(true)); }
    catch (e) { $("schemaInfo").textContent = "Could not load the reference: " + e.message; }
  });
  // Drag and drop a policy file anywhere to import it.
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", async (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (!file) return;
    try { importPolicies(JSON.parse(await file.text())); }
    catch (err) { showMessages([{ level: "error", text: `Could not import ${file.name}: ${err.message}` }]); }
  });
  // "/" focuses search, Escape clears it.
  document.addEventListener("keydown", (e) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (e.key === "/" && !typing) { e.preventDefault(); $("search").focus(); }
    if (e.key === "Escape" && document.activeElement === $("search")) { $("search").value = ""; applyFilters(); }
  });
}

(async function main() {
  wire();
  try {
    const data = await loadSchema(false);
    schema = data;
    defs = data.definitions || {};
    const saved = JSON.parse(localStorage.getItem(STORE) || "null");
    if (saved && saved.channel) { state.channel = saved.channel; $("channel").value = saved.channel; }
    if (saved && saved.version) state.version = saved.version;
    render(data);
    restore();
    ready = true;
    update();
  } catch (e) {
    $("schemaInfo").textContent = "Could not load the policy reference: " + e.message;
  }
})();
