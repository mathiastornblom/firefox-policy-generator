"use strict";

// ---------- state ----------
const $ = (id) => document.getElementById(id);
const DOCS = "https://firefox-admin-docs.mozilla.org/reference/policies/";
const STORE = "ffpg-state-v1";
const TOUR_KEY = "ffpg-tour-v1"; // set once the guided tour was shown
const SOURCES_KEY = "ffpg-template-sources"; // template repositories added in the page
const UPDATE_KEY = "ffpg-update-dismissed"; // newest release tag the user closed the banner for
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

// ---------- value checks ----------
const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);

const settings = (n) => `${n} setting${n === 1 ? "" : "s"}`;

// same compares two JSON values; the order of keys in objects doesn't matter.
function same(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && same(a[k], b[k]));
  }
  return a === b;
}

const TYPE_TEXT = { boolean: "true or false", string: "text", number: "a number", integer: "a whole number", array: "a list", object: "a JSON object" };

function hasType(v, type) {
  switch (type) {
    case "boolean": return typeof v === "boolean" || v === 0 || v === 1; // Firefox takes 0 and 1 too
    case "string": return typeof v === "string";
    case "number": return typeof v === "number";
    case "integer": return Number.isInteger(v);
    case "array": return Array.isArray(v);
    case "object": return isObj(v);
    default: return true;
  }
}

// checkValue says why a value doesn't fit Mozilla's reference, or returns "".
// Names the reference doesn't have inside an object are allowed, as in Firefox.
function checkValue(rawNode, value, path = "") {
  const node = resolve(rawNode);
  const at = path ? path + " " : "";
  let v = value;
  if (typeof v === "string" && node.contentMediaType === "application/json") {
    try { v = JSON.parse(v); } catch (_) { return `${at}must be valid JSON`; }
  }
  const types = [node.type].flat().filter(Boolean);
  if (types.length && !types.some((t) => hasType(v, t))) return `${at}must be ${types.map((t) => TYPE_TEXT[t] || t).join(" or ")}`;
  const choices = choicesOf(node);
  if (choices) {
    if (!choices.some((c) => same(c.const, v))) return `${at}must be one of ${choices.map((c) => JSON.stringify(c.const)).join(", ")}`;
  } else {
    for (const alt of [node.anyOf, node.oneOf]) {
      if (!Array.isArray(alt) || !alt.length) continue;
      const errs = alt.map((n) => checkValue(n, v, path));
      if (errs.every(Boolean)) return errs[0];
    }
  }
  if (typeof v === "string") {
    if (node.maxLength !== undefined && v.length > node.maxLength) return `${at}is too long`;
    if (node.minLength !== undefined && v.length < node.minLength) return `${at}must not be empty`;
    if (node.format === "moz-url") { try { new URL(v); } catch (_) { return `${at}must be a full web address`; } }
    if (node.pattern && !new RegExp(node.pattern).test(v)) return `${at}has the wrong form`;
  }
  if (Array.isArray(v)) {
    if (node.minItems !== undefined && v.length < node.minItems) return `${at}needs at least ${node.minItems} value(s)`;
    if (isObj(node.items)) {
      for (let i = 0; i < v.length; i++) {
        const e = checkValue(node.items, v[i], `${path}[${i + 1}]`);
        if (e) return e;
      }
    }
  }
  if (isObj(v)) {
    for (const k of node.required || []) if (!(k in v)) return `${at}needs ${k}`;
    for (const [k, x] of Object.entries(v)) {
      const sub = path ? `${path}.${k}` : k;
      let hit = false;
      if (node.properties && Object.hasOwn(node.properties, k)) {
        hit = true;
        const e = checkValue(node.properties[k], x, sub);
        if (e) return e;
      }
      for (const [re, n] of Object.entries(node.patternProperties || {})) {
        if (hit || !new RegExp(re).test(k)) continue;
        hit = true;
        const e = checkValue(n, x, sub);
        if (e) return e;
      }
      if (!hit && node.additionalProperties === false) return `${at}has no option ${k}`;
      if (!hit && isObj(node.additionalProperties)) {
        const e = checkValue(node.additionalProperties, x, sub);
        if (e) return e;
      }
    }
  }
  return "";
}

// missingParts lists the options inside a value that the chosen version doesn't have.
function missingParts(rawNode, v, path) {
  const node = resolve(rawNode);
  if (!isObj(v) || !node.properties) return [];
  const out = [];
  for (const [k, x] of Object.entries(v)) {
    if (!Object.hasOwn(node.properties, k)) continue;
    const sub = resolve(node.properties[k]);
    if (!supported(sub)) out.push(`${path}.${k}`);
    else out.push(...missingParts(sub, x, `${path}.${k}`));
  }
  return out;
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
    def: example !== false,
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
    enabled: false, review: false, rawMode: false, expanded: false, supported: true,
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

  const review = el("span", "tag review", "check value");
  review.title = "This value came from a template as an example. Edit it to fit your environment.";
  review.hidden = true;
  const eluxTag = el("span", "tag elux", "eLux");
  eluxTag.hidden = true;
  tdN.append(review, eluxTag);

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

  Object.assign(p, { tr, detail, cb, lock, reviewTag: review, eluxTag, nameCell: tdN, dt, valueCell: tdV, actions: tdA, quick });
  tr.addEventListener("mouseenter", (e) => showLockTip(p, e));
  tr.addEventListener("mousemove", moveLockTip);
  tr.addEventListener("mouseleave", hideLockTip);

  cb.addEventListener("change", () => {
    if (cb.checked && lockHits(p).length) { cb.checked = false; return; }
    p.enabled = cb.checked;
    // Ticking an on/off setting starts it at its default value.
    if (p.enabled && p.form.bool) { p.set(p.form.def); p.review = false; }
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
    // On/off settings flip between Enabled and Disabled in one click.
    p.set(p.get([]) !== true);
    p.review = false;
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
  const ex = eluxSets(p.name);
  if (ex.length) {
    add(`eLux sets this itself: ${ex.map(eluxLine).join("; ")}. ` + (eluxMerges(p.name)
      ? "Your entries are added to eLux's; for the same entry, yours wins."
      : "A value in your file replaces it as a whole."), "msg info");
    for (const e of ex) {
      if (e.fixed && eluxMerges(p.name)) add("In detail: " + JSON.stringify(e.fixed), "muted");
      if (e.lost) add(e.lost, "muted");
    }
  }
  for (const l of eluxLocks(p)) add(`No effect on eLux, because eLux sets ${l.by} to ${JSON.stringify(elux.defaults[l.by])} itself. Set ${l.by} to another value in your file too if you need this setting.`, "msg warn");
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
  p.reviewTag.hidden = !(p.enabled && p.review);
  const ex = eluxSets(p.name);
  p.eluxTag.hidden = !ex.length;
  p.eluxTag.title = ex.length ? "eLux sets this itself: " + ex.map(eluxLine).join("; ") : "";
  const s = summarize(p);
  p.valueCell.textContent = s.text;
  p.valueCell.title = s.title;
  const isBool = !!p.form.bool;
  p.quick.hidden = !isBool;
  // Actions show only on ticked rows. The quick button offers the opposite of the current value.
  p.actions.classList.toggle("off", !p.enabled);
  if (isBool) p.quick.textContent = p.get([]) === true ? "Disable" : "Enable";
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

// ---------- what eLux sets itself ----------
// On UniconOS, eLux starts Firefox with its own policies and merges the files in
// /setup/firefox/policies/ on top. So the user's file always wins over eLux, and
// what matters is which of eLux's values it replaces. See web/elux.json.
let elux = null;
const onUnicon = () => $("format").value === "unicon";

// eluxSets lists what eLux sets for a policy, when the file is for UniconOS.
// value is missing when it depends on the device's settings.
function eluxSets(name) {
  if (!elux || !onUnicon()) return [];
  const out = [];
  if (Object.hasOwn(elux.defaults, name)) out.push({ value: elux.defaults[name], when: "always" });
  if (Object.hasOwn(elux.launch, name)) out.push(elux.launch[name]);
  return out;
}

const eluxLine = (e) => `${e.sets || JSON.stringify(e.value)} (${e.when})`;
const eluxMerges = (name) => elux.merged.includes(name);

// eluxReplaced tells whether a value in the user's file takes the place of eLux's.
const eluxReplaced = (name, value) => !!elux && !eluxMerges(name) && eluxSets(name).some((e) => !("value" in e) || !same(e.value, value));

// eluxLocks lists the conflict rules by which one of eLux's defaults, that the
// user's file doesn't set itself, makes a selected setting have no effect.
function eluxLocks(p) {
  if (!elux || !onUnicon() || !p.node.locks) return [];
  return p.node.locks.filter((l) => {
    const c = policies.get(l.by);
    if (!c || !c.supported || c.enabled || !Object.hasOwn(elux.defaults, l.by)) return false;
    return l.when === "set" || same(elux.defaults[l.by], l.value);
  });
}

// eluxMessages are the summary's messages about eLux.
function eluxMessages(rows) {
  if (!elux || !onUnicon()) return [];
  const msgs = [];
  const replaced = rows.filter((p) => eluxReplaced(p.name, p.get([])));
  if (replaced.length) {
    const it = replaced.length > 1 ? "these" : "it";
    msgs.push({
      level: "warn",
      text: `Your file replaces values that eLux sets itself: ${replaced.map((p) => `${p.name}, where eLux sets ${eluxSets(p.name).map(eluxLine).join(" and ")}`).join("; ")}. On a device your file always wins over eLux, whatever its name, and each policy is replaced as a whole.`,
      actions: [{ label: `Keep eLux's: remove ${it} from my file`, fn: () => { for (const p of replaced) { p.enabled = false; p.review = false; } changed(); } }],
    });
  }
  const off = rows.filter((p) => !lockHits(p).length && eluxLocks(p).length);
  if (off.length) msgs.push({ level: "warn", text: `No effect on eLux, because of a value eLux sets itself: ${off.map((p) => `${p.name} (by ${eluxLocks(p).map((l) => `${l.by}: ${JSON.stringify(elux.defaults[l.by])}`).join(", ")})`).join(", ")}. Remove them, or also set that other policy to another value in your file.` });
  const merged = rows.filter((p) => eluxMerges(p.name));
  const text = merged.filter((p) => !isObj(p.get([])));
  if (text.length) msgs.push({ level: "warn", text: `eLux ignores ${text.map((p) => p.name).join(" and ")} when the value is text instead of a JSON object.` });
  const added = merged.filter((p) => !text.includes(p));
  if (added.length) msgs.push({ level: "info", text: `eLux adds your ${added.map((p) => p.name).join(" and ")} to its own, entry by entry. For the same entry, yours wins.` });
  return msgs;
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
  renderSummary();
  if (!$("tplPanel").hidden) renderTemplates();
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
  p.review = false;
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
    if (p.review) n.append(el("span", "tag review", "check value"));
    const ex = eluxSets(p.name);
    if (ex.length || eluxLocks(p).length) {
      const off = eluxLocks(p).length > 0;
      const over = eluxReplaced(p.name, p.get([]));
      const tg = el("span", off || over ? "tag warn" : "tag elux", off ? "no effect on eLux" : over ? "overrides eLux" : eluxMerges(p.name) ? "added to eLux's" : "same as eLux");
      tg.title = ex.length ? "eLux sets this itself: " + ex.map(eluxLine).join("; ") : eluxLocks(p).map((l) => l.reason).join(" ");
      n.append(tg);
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
  const toReview = rows.filter((p) => p.review).map((p) => p.name);
  if (toReview.length) msgs.push({ level: "warn", text: `Example values from a template, check them before you use the file: ${toReview.join(", ")}.` });
  const locked = rows.filter((p) => lockHits(p).length);
  if (locked.length) msgs.push({ level: "warn", text: `${locked.length} selected setting(s) have no effect because another selected setting overrides them: ${locked.map((p) => `${p.name} (by ${lockHits(p).map((h) => h.by).join(", ")})`).join(", ")}. Firefox ignores them; remove them or change the other setting.` });
  if (warnings.length) msgs.push({ level: "warn", text: `Selected but not available in ${channelLabel()} ${versionLabel()}, so left out: ${warnings.join(", ")}` });
  msgs.push(...eluxMessages(rows));
  msgs.push({ level: "ok", text: `${Object.keys(out).length} settings in the file.` });
  showMessages(msgs);
}

function showMessages(list) {
  $("messages").replaceChildren(...list.map((m) => {
    const p = document.createElement("p");
    p.className = "msg " + m.level;
    p.textContent = m.text;
    for (const a of m.actions || []) {
      const b = el("button", "btn-outline btn-small msg-action", a.label);
      b.type = "button";
      b.addEventListener("click", a.fn);
      p.append(document.createElement("br"), b);
    }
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
// selection returns the values and review marks of everything selected, also
// settings the chosen version doesn't have, so they come back with another version.
function selection() {
  const sel = {};
  const review = [];
  for (const p of policies.values()) {
    if (!p.enabled) continue;
    const errs = [];
    const v = p.get(errs);
    if (errs.length || v === undefined) continue;
    sel[p.name] = v;
    if (p.review) review.push(p.name);
  }
  return { policies: sel, review };
}

// restoreSelection puts back a saved selection as it was.
function restoreSelection(saved) {
  const data = isObj(saved.policies) ? saved.policies : {};
  const review = Array.isArray(saved.review) ? saved.review : [];
  for (const p of policies.values()) {
    p.enabled = Object.hasOwn(data, p.name);
    p.review = p.enabled && review.includes(p.name);
    if (p.enabled) p.set(data[p.name]);
  }
  changed();
}

// applySelection adds settings to the selection. Values that don't fit Mozilla's
// reference are left out and reported.
function applySelection(data) {
  const r = { count: 0, unknown: [], invalid: [], replaced: [], unavailable: [], parts: [] };
  for (const [name, value] of Object.entries(data)) {
    const p = policies.get(name);
    if (!p) { r.unknown.push(name); continue; }
    const err = checkValue(p.node, value);
    if (err) { r.invalid.push(`${name} (${err})`); continue; }
    if (p.enabled && !same(p.get([]), value)) r.replaced.push(name);
    p.set(value);
    p.enabled = true;
    p.review = false;
    if (!p.supported) r.unavailable.push(name);
    else r.parts.push(...missingParts(p.node, value, name));
    r.count++;
  }
  return r;
}

// skippedLines explains what applySelection left out.
function skippedLines(r) {
  const lines = [];
  if (r.unknown.length) lines.push(`Not in Mozilla's reference, skipped: ${r.unknown.join(", ")}.`);
  if (r.invalid.length) lines.push(`Wrong value, skipped: ${r.invalid.join(", ")}.`);
  if (r.unavailable.length) lines.push(`Not available in ${channelLabel()} ${versionLabel()}, so left out of the file (pick another version to see them): ${r.unavailable.join(", ")}.`);
  if (r.parts.length) lines.push(`Options ${channelLabel()} ${versionLabel()} doesn't have, so not used: ${r.parts.join(", ")}.`);
  return lines;
}

function importPolicies(obj) {
  if (!isObj(obj)) throw new Error("The file is not a JSON object.");
  if (isTemplateFile(obj)) { applyTemplate(obj, true); return; }
  const data = isObj(obj.policies) ? obj.policies : obj;
  for (const p of policies.values()) { p.enabled = false; p.review = false; }
  const r = applySelection(data);
  $("onlySelected").checked = true;
  state.category = "";
  changed();
  const lines = skippedLines(r);
  showNotice(lines.length ? "warn" : "ok", `Imported ${settings(r.count)}.`, lines);
}

function save() {
  if (!ready) return;
  try {
    localStorage.setItem(STORE, JSON.stringify({
      channel: state.channel, version: state.version,
      format: $("format").value, filename: $("filename").value, ...selection(),
    }));
  } catch (_) { /* storage may be unavailable */ }
}

// ---------- notice bar ----------
// showNotice puts a dismissable message under the header. actions: [[label, fn], …]
function showNotice(kind, title, lines = [], actions = []) {
  showBannerIn($("notice"), kind, (box) => {
    const t = el("div", "b-text");
    t.append(el("div", "b-title", title));
    if (lines.length) {
      const ul = el("ul");
      for (const l of lines) ul.append(el("li", null, l));
      t.append(ul);
    }
    const acts = el("div", "b-actions");
    for (const [label, fn] of actions) {
      const b = el("button", "btn-outline btn-small", label);
      b.type = "button";
      b.addEventListener("click", () => { hideNotice(); fn(); });
      acts.append(b);
    }
    const close = el("button", "icon-btn", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss");
    close.addEventListener("click", hideNotice);
    acts.append(close);
    box.append(el("span", "b-icon", kind === "warn" ? "⚠" : kind === "ok" ? "✓" : "ⓘ"), t, acts);
  });
}
function hideNotice() { $("notice").hidden = true; }

// ---------- templates ----------
// Ready-made policy sets from the community repository (see community.go).
let community = null; // { source, url, repo, reason, templates }

function ownSources() {
  try {
    const v = JSON.parse(localStorage.getItem(SOURCES_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch (_) { return []; }
}
function setOwnSources(list) {
  try { localStorage.setItem(SOURCES_KEY, JSON.stringify(list)); } catch (_) { /* storage may be unavailable */ }
}

async function loadCommunity(refresh) {
  $("tplSource").textContent = "Loading templates…";
  try {
    const q = new URLSearchParams();
    if (refresh) q.set("refresh", "1");
    for (const s of ownSources()) q.append("extra", s);
    const res = await fetch("/api/community-templates" + (q.size ? "?" + q : ""));
    if (!res.ok) throw new Error(await res.text());
    community = await res.json();
  } catch (e) {
    community = { source: "error", reason: e.message, templates: [], sources: [] };
  }
  $("tplRepoLink").href = community.repo || "https://github.com/mathiastornblom/browser-policy-templates";
  renderTemplates();
}

// A template without a browsers list is for this program's browser.
const tplFits = (t) => !Array.isArray(t.browsers) || !t.browsers.length || t.browsers.includes("firefox");
const tplEntries = (t) => Object.entries(isObj(t.policies) ? t.policies : {});
// Firefox has no recommended level, so a template's recommended settings are not used.
const tplRecommended = (t) => Object.keys(isObj(t.recommended) ? t.recommended : {});

// tplCheck tells which settings of a template can't be used in the current channel and version.
function tplCheck(t) {
  const out = { ok: 0, unknown: [], unavailable: [], parts: [], invalid: [] };
  for (const [name, v] of tplEntries(t)) {
    const p = policies.get(name);
    if (!p) out.unknown.push(name);
    else if (checkValue(p.node, v)) out.invalid.push(name);
    else if (!p.supported) out.unavailable.push(name);
    else { out.ok++; out.parts.push(...missingParts(p.node, v, name)); }
  }
  return out;
}

function renderTemplates() {
  if (!community) return;
  const others = (community.sources || []).filter((x) => x.kind !== "community" && x.ok).length;
  const from = others ? ` from ${others + 1} sources` : "";
  const src = community.source === "live"
    ? `${community.templates.length} templates${from || " from the community repository"}`
    : community.source === "embedded"
      ? `${community.templates.length} templates${from}, community ones built in` + (community.reason ? ` (could not download the newest: ${community.reason})` : " (offline mode)")
      : `Could not load templates: ${community.reason}`;
  renderSources();
  $("tplSource").textContent = src;
  $("tplSource").title = community.url || "";
  const terms = $("tplSearch").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = community.templates.filter((t) => {
    const hay = [t.name, t.description, ...(t.tags || []), t.author || "", sourceOf(t).name || "", ...tplEntries(t).map((e) => e[0])].join(" ").toLowerCase();
    return terms.every((w) => hay.includes(w));
  });
  // Templates that can't be used here last.
  list.sort((a, b) => Number(tplFits(b)) - Number(tplFits(a)));
  $("tplList").replaceChildren(...list.map(templateCard));
  if (!list.length) $("tplList").append(el("p", "empty", community.templates.length ? "No templates match." : "No templates available."));
}

const sourceOf = (t) => (community.sources || []).find((x) => x.id === t.source) || { id: t.source || "", name: "", kind: "community" };
const safeRepo = (u) => (typeof u === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(u) ? u : "");
const SOURCE_KIND = { community: "community repository", listed: "listed in the community repository", yours: "added by you" };

function renderSources() {
  const list = community.sources || [];
  $("tplSourceList").replaceChildren(...list.map((x) => {
    const li = el("li");
    const repo = safeRepo(x.repo);
    let name;
    if (repo) { name = el("a", "src-name", x.name); name.href = repo; name.target = "_blank"; name.rel = "noopener"; }
    else name = el("span", "src-name", x.name);
    li.append(name, el("span", "muted small", SOURCE_KIND[x.kind] || x.kind));
    li.append(x.ok ? el("span", "muted small", `${x.count} templates`) : el("span", "msg warn", x.reason || "Not read."));
    if (x.kind === "yours") {
      const rm = el("button", "btn-link small", "Remove");
      rm.type = "button";
      rm.addEventListener("click", () => {
        setOwnSources(ownSources().filter((v) => v !== x.name));
        loadCommunity(false);
      });
      li.append(rm);
    }
    return li;
  }));
}

async function addSource() {
  const v = $("tplSourceInput").value.trim();
  if (!v) return;
  const own = ownSources();
  if (own.includes(v)) { $("tplSourceMsg").textContent = "That source is already in the list."; return; }
  own.push(v);
  setOwnSources(own);
  $("tplSourceInput").value = "";
  $("tplSourceMsg").textContent = "";
  await loadCommunity(false);
  // The program leaves out a repository it reads already, such as the community one.
  if (community.source !== "error" && !community.sources.some((x) => x.kind === "yours" && x.name === v)) {
    setOwnSources(ownSources().filter((x) => x !== v));
    $("tplSourceMsg").textContent = "Not added: that repository is already in the list, or the list of sources is full.";
  }
}

function templateCard(t) {
  const fits = tplFits(t);
  const card = el("div", "tpl-card" + (fits ? "" : " off"));
  const h = el("h3", null, t.name);
  if (!fits) h.append(el("span", "tag warn", "not for Firefox"));
  card.append(h, el("p", null, t.description || ""));
  if (t.tags && t.tags.length) {
    const tags = el("div", "tpl-tags");
    for (const g of t.tags) tags.append(el("span", null, g));
    card.append(tags);
  }
  const entries = tplEntries(t);
  const meta = [settings(entries.length)];
  if (t.author) meta.push(`by ${t.author}`);
  const src = sourceOf(t);
  if (src.kind !== "community" && src.name) meta.push(`from ${src.name}${src.kind === "yours" ? " (added by you, not reviewed)" : ""}`);
  if (t.minVersion) meta.push(`for version ${t.minVersion} and later`);
  card.append(el("div", "tpl-meta", meta.join(" · ")));
  if (t.review && t.review.length) card.append(el("p", "msg warn", `Change before use: ${t.review.join(", ")}.`));
  if (t.notes) card.append(el("p", "muted", t.notes));
  const c = tplCheck(t);
  const skip = [];
  if (c.unavailable.length) skip.push(`not in ${channelLabel()} ${versionLabel()}: ${c.unavailable.join(", ")}`);
  if (c.parts.length) skip.push(`options ${channelLabel()} ${versionLabel()} doesn't have: ${c.parts.join(", ")}`);
  if (c.unknown.length) skip.push(`not in Mozilla's reference: ${c.unknown.join(", ")}`);
  if (c.invalid.length) skip.push(`wrong value: ${c.invalid.join(", ")}`);
  if (tplRecommended(t).length) skip.push(`recommended settings, which Firefox doesn't have: ${tplRecommended(t).join(", ")}`);
  if (fits && skip.length) card.append(el("p", "msg warn", "Some settings won't be used: " + skip.join("; ") + "."));

  const byElux = fits ? tplEntries(t).filter(([n, v]) => eluxReplaced(n, v)).map(([n]) => n) : [];
  if (byElux.length) card.append(el("p", "msg info", `On eLux, this replaces values that eLux sets itself: ${byElux.join(", ")}. The summary shows them.`));

  const details = el("div");
  details.hidden = true;
  const table = el("table");
  for (const [name, v] of entries) {
    const tr = el("tr");
    const p = policies.get(name);
    const n = el("td", null, name);
    if (p && p.node.description) n.title = p.node.description;
    const simple = p && !checkValue(p.node, v) && (v === null || typeof v !== "object");
    const val = el("td", "v", simple ? summarize({ enabled: true, form: p.form, get: () => v }).text : JSON.stringify(v));
    const note = el("td");
    if (p && p.enabled && !same(p.get([]), v)) note.append(el("span", "tag warn", "replaces your value"));
    tr.append(n, val, note);
    table.append(tr);
  }
  details.append(table);

  const buttons = el("div", "tpl-buttons");
  const add = el("button", "btn-primary btn-small", "Add to selection");
  add.type = "button";
  add.disabled = !fits || !entries.length;
  add.addEventListener("click", () => applyTemplate(t, false));
  const repl = el("button", "btn-outline btn-small", "Replace selection");
  repl.type = "button";
  repl.disabled = !fits || !entries.length;
  repl.addEventListener("click", () => applyTemplate(t, true));
  const show = el("button", "btn-link small", "Show settings");
  show.type = "button";
  show.addEventListener("click", () => {
    details.hidden = !details.hidden;
    show.textContent = details.hidden ? "Show settings" : "Hide settings";
  });
  buttons.append(add, repl, show);
  card.append(buttons, details);
  return card;
}

function isTemplateFile(obj) {
  return typeof obj.id === "string" && typeof obj.name === "string" && (isObj(obj.policies) || isObj(obj.recommended));
}

// applyTemplate adds a template's settings to the selection, or replaces the selection with them.
function applyTemplate(t, replace) {
  if (!tplFits(t)) { showNotice("warn", `“${t.name}” is not a Firefox template, so it was not loaded.`); return; }
  const selected = [...policies.values()].filter((p) => p.enabled);
  if (replace && selected.length && !confirm(`Replace your selection (${settings(selected.length)}) with the template “${t.name}”?`)) return;
  if (replace) for (const p of selected) { p.enabled = false; p.review = false; }
  const r = applySelection(isObj(t.policies) ? t.policies : {});
  const rejected = new Set([...r.unknown, ...r.invalid.map((x) => x.split(" ")[0])]);
  const used = tplEntries(t).map((e) => e[0]).filter((n) => !rejected.has(n));
  const review = (Array.isArray(t.review) ? t.review : []).filter((n) => used.includes(n));
  for (const n of review) policies.get(n).review = true;
  closePanel("tplPanel");
  $("onlySelected").checked = true;
  $("search").value = "";
  state.category = "";
  goStep(1);
  changed();

  const lines = [];
  if (review.length) lines.push(`Change these example values before you use the file (marked “check value”): ${review.join(", ")}.`);
  if (r.replaced.length) lines.push(`Replaced your values of: ${r.replaced.join(", ")}.`);
  const rec = tplRecommended(t);
  if (rec.length) lines.push(`Firefox has no recommended level, so these were skipped: ${rec.join(", ")}.`);
  lines.push(...skippedLines(r));
  const moot = used.map((n) => policies.get(n)).filter((p) => lockHits(p).length);
  if (moot.length) lines.push(`No effect, because another selected setting overrides them: ${moot.map((p) => p.name).join(", ")}.`);
  showNotice(lines.length ? "warn" : "ok", `${replace ? "Replaced your selection with" : "Added"} the template “${t.name}”: ${settings(r.count)}.`, lines);
}

const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

// downloadTemplate saves the current selection in the community template format.
function downloadTemplate() {
  const name = $("tplName").value.trim();
  if (!name) { $("tplSaveMsg").textContent = "Give the template a name."; $("tplName").focus(); return; }
  const { policies: sel, review } = selection();
  const names = Object.keys(sel).sort((a, b) => a.localeCompare(b));
  if (!names.length) { $("tplSaveMsg").textContent = "Select some settings first."; return; }
  const t = { id: slug(name) || "my-template", name, description: $("tplDesc").value.trim() };
  const tags = $("tplTags").value.split(",").map((x) => x.trim()).filter(Boolean);
  if (tags.length) t.tags = tags;
  if (state.version !== "latest") t.minVersion = Number(state.version);
  if (review.length) t.review = review;
  t.policies = Object.fromEntries(names.map((n) => [n, sel[n]]));
  const a = el("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(t, null, 2) + "\n"], { type: "application/json" }));
  a.download = `${t.id}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  $("tplSaveMsg").textContent = `Downloaded ${t.id}.json with ${settings(names.length)}.`;
}

// ---------- panels ----------
function openPanel(id) {
  hideLockTip();
  $(id).hidden = false;
  if (id === "tplPanel") { renderTemplates(); $("tplSearch").focus(); }
  if (id === "helpPanel") $("helpClose").focus();
}
function closePanel(id) { $(id).hidden = true; }
const openPanelId = () => ["tplPanel", "helpPanel"].find((id) => !$(id).hidden);

// ---------- guided tour ----------
// Each step points at one or more elements; a step without targets is centred.
const TOUR = [
  { title: "Welcome", text: "This program builds policy files for Firefox. You pick settings with tickboxes, and it writes the JSON file for you. This short tour shows the main parts; it takes about a minute." },
  { sel: ["#channel", "#version"], title: "Channel and version", text: "Choose what your devices run: Firefox, Firefox ESR or Firefox Enterprise, and the version. Only settings that exist there are listed and written to the file." },
  { sel: [".cats"], title: "Categories", text: "Browse settings by category. The number next to a category shows how many settings you picked there." },
  { sel: ["#search"], title: "Search", text: "Search names, descriptions and categories. Press / to jump here from anywhere, Esc to clear." },
  { sel: ["#rows tr.row"], title: "A setting", text: "Tick the box to include a setting. Its buttons then appear on the right: Edit opens a form for the value, and on/off settings get a button that flips them. › shows what a setting does and which versions support it." },
  { sel: ["#templatesBtn"], title: "Templates", text: "Start from a ready-made set, such as a kiosk, a shared PC or a privacy baseline. Templates come from a community repository on GitHub, and you can save your own selection as a template." },
  { sel: ["#importBtn"], title: "Import", text: "Load a policy file you made before, or drop it anywhere on the page. Your selection is also saved in this browser and comes back next time." },
  { sel: [".steps"], title: "Summary and download", text: "When you're done, click Next (bottom left) to go to the Summary. There you check the list, pick the format (UniconOS by default), name the file and download it." },
  { sel: ["#helpBtn"], title: "Help", text: "Open the help any time with this button or by pressing ?. You can restart this tour from there." },
];
let tourAt = -1;

function startTour() {
  closePanel("helpPanel");
  closePanel("tplPanel");
  if (!$("editor").hidden) cancelEditor();
  goStep(1);
  tourAt = 0;
  $("tour").hidden = false;
  showTourStep();
}

function endTour() {
  tourAt = -1;
  $("tour").hidden = true;
  try { localStorage.setItem(TOUR_KEY, "1"); } catch (_) { /* storage may be unavailable */ }
}

function tourRect(step) {
  if (!step.sel) return null;
  let r = null;
  for (const sel of step.sel) {
    const e = document.querySelector(sel);
    if (!e || !e.offsetParent) continue;
    const b = e.getBoundingClientRect();
    if (!b.width || !b.height) continue;
    r = r ? { left: Math.min(r.left, b.left), top: Math.min(r.top, b.top), right: Math.max(r.right, b.right), bottom: Math.max(r.bottom, b.bottom) }
      : { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
  }
  if (!r) return null;
  // Keep tall targets (the category list) on screen.
  r.bottom = Math.min(r.bottom, window.innerHeight - 8);
  return r;
}

function showTourStep() {
  const step = TOUR[tourAt];
  $("tourStep").textContent = `${tourAt + 1} of ${TOUR.length}`;
  $("tourTitle").textContent = step.title;
  $("tourText").textContent = step.text;
  $("tourBack").disabled = tourAt === 0;
  $("tourNext").textContent = tourAt === TOUR.length - 1 ? "Done" : "Next";
  placeTour();
  $("tourNext").focus();
}

function placeTour() {
  if (tourAt < 0) return;
  const hole = $("tourHole");
  const card = $("tourCard");
  const r = tourRect(TOUR[tourAt]);
  const pad = 6;
  const cw = card.offsetWidth, ch = card.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  if (!r) {
    hole.classList.add("none");
    card.style.left = `${(vw - cw) / 2}px`;
    card.style.top = `${Math.max(12, (vh - ch) / 2.5)}px`;
    return;
  }
  hole.classList.remove("none");
  Object.assign(hole.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.right - r.left + 2 * pad}px`, height: `${r.bottom - r.top + 2 * pad}px` });
  let left, top;
  if (r.bottom + 14 + ch < vh) { top = r.bottom + 14; left = r.left; }           // below
  else if (r.top - 14 - ch > 0) { top = r.top - 14 - ch; left = r.left; }       // above
  else if (r.right + 14 + cw < vw) { left = r.right + 14; top = r.top; }        // right
  else { left = r.left - 14 - cw; top = r.top; }                                // left
  card.style.left = `${Math.min(Math.max(12, left), vw - cw - 12)}px`;
  card.style.top = `${Math.min(Math.max(12, top), vh - ch - 12)}px`;
}

function tourMove(d) {
  const n = tourAt + d;
  if (n < 0) return;
  if (n >= TOUR.length) { endTour(); return; }
  tourAt = n;
  showTourStep();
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

function showBanner(kind, build) { showBannerIn($("dlBanner"), kind, build); }

function showBannerIn(b, kind, build) {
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
  // Keep the current selection when the reference is loaded again.
  const previous = policies.size ? selection() : null;
  schema = data;
  defs = data.definitions || {};
  policies.clear();
  compatRows.length = 0;
  for (const name of Object.keys(data.properties)) policies.set(name, buildPolicy(name, data.properties[name]));
  fillVersions(state.version);
  applyVersion();
  if (previous) restoreSelection(previous);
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
  catch (err) { showNotice("warn", `Could not import ${file.name}: ${err.message}`); }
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
  $("format").addEventListener("change", () => {
    changed();
    for (const p of policies.values()) if (p.expanded) fillDescription(p.dt, p, true);
  });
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
    for (const p of policies.values()) { p.enabled = false; p.review = false; }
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

  // Templates and help panels
  $("templatesBtn").addEventListener("click", () => openPanel("tplPanel"));
  $("helpBtn").addEventListener("click", () => openPanel("helpPanel"));
  $("tplClose").addEventListener("click", () => closePanel("tplPanel"));
  $("helpClose").addEventListener("click", () => closePanel("helpPanel"));
  for (const id of ["tplPanel", "helpPanel"]) $(id).addEventListener("click", (e) => { if (e.target === $(id)) closePanel(id); });
  $("tplSearch").addEventListener("input", renderTemplates);
  $("tplRefresh").addEventListener("click", () => loadCommunity(true));
  $("tplSourceAdd").addEventListener("click", addSource);
  $("tplSourceInput").addEventListener("keydown", (e) => { if (e.key === "Enter") addSource(); });
  $("tplDownload").addEventListener("click", downloadTemplate);
  $("tourBtn").addEventListener("click", startTour);

  // Guided tour
  $("tourNext").addEventListener("click", () => tourMove(1));
  $("tourBack").addEventListener("click", () => tourMove(-1));
  $("tourSkip").addEventListener("click", endTour);
  window.addEventListener("resize", placeTour);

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
    if (tourAt >= 0) {
      if (e.key === "Escape") endTour();
      if (e.key === "ArrowRight") tourMove(1);
      if (e.key === "ArrowLeft") tourMove(-1);
      return;
    }
    const panel = openPanelId();
    if (panel) {
      if (e.key === "Escape") closePanel(panel);
      return;
    }
    if (!$("editor").hidden) {
      if (e.key === "Escape") cancelEditor();
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveEditor();
      return;
    }
    if (e.key === "/" && !typing) { e.preventDefault(); $("search").focus(); }
    if (e.key === "?" && !typing) { e.preventDefault(); openPanel("helpPanel"); }
    if (e.key === "Escape" && document.activeElement === $("search")) { $("search").value = ""; renderTable(); }
  });
}

// welcome starts the tour on the first run, and tells people who used an older
// version once about templates and the tour.
function welcome(firstRun) {
  let seen = true;
  try { seen = localStorage.getItem(TOUR_KEY) !== null; } catch (_) { /* storage may be unavailable */ }
  if (seen) return;
  if (firstRun) { startTour(); return; }
  try { localStorage.setItem(TOUR_KEY, "1"); } catch (_) { /* storage may be unavailable */ }
  showNotice("info", "New: ready-made templates, and a short tour of the program.", [], [["Take the tour", startTour], ["Open templates", () => openPanel("tplPanel")]]);
}

// ---------- new release banner ----------
// The program asks GitHub once per run for its releases. A banner names the
// newest one and shows the notes of every release since the running version.
async function checkUpdate() {
  let u;
  try { u = await (await fetch("/api/update")).json(); } catch (_) { return; }
  if (!u || !u.available) return;
  let dismissed = "";
  try { dismissed = localStorage.getItem(UPDATE_KEY) || ""; } catch (_) { /* storage may be unavailable */ }
  if (dismissed === u.latest) return;
  renderUpdate(u);
}

function renderUpdate(u) {
  showBannerIn($("updateBanner"), "update", (box) => {
    const t = el("div", "b-text");
    const more = u.newer.length > 1 ? ` ${u.newer.length} releases since yours.` : "";
    t.append(el("div", "b-title", `A new version is out: ${u.latest} (you have ${u.current}).${more}`));
    const d = el("details", "release-notes");
    d.append(el("summary", null, u.newer.length > 1 ? "What's new in these releases" : `What's new in ${u.latest}`));
    const list = el("div", "release-list");
    for (const r of u.newer) list.append(releaseBlock(r));
    d.append(list);
    t.append(d);
    const acts = el("div", "b-actions");
    const dl = safeLink(u.url, "Download " + u.latest, "btn-outline btn-small");
    if (dl) acts.append(dl);
    const close = el("button", "icon-btn", "✕");
    close.type = "button";
    close.title = `Hide until a version newer than ${u.latest} is out`;
    close.setAttribute("aria-label", "Dismiss");
    close.addEventListener("click", () => {
      try { localStorage.setItem(UPDATE_KEY, u.latest); } catch (_) { /* storage may be unavailable */ }
      $("updateBanner").hidden = true;
    });
    acts.append(close);
    box.append(el("span", "b-icon", "★"), t, acts);
  });
}

function releaseBlock(r) {
  const sec = el("section", "release");
  const h = el("div", "release-head");
  const title = r.name ? `${r.tag} · ${r.name}` : r.tag;
  h.append(safeLink(r.url, title) || el("span", null, title));
  if (r.published) {
    const d = new Date(r.published);
    if (!isNaN(d)) h.append(el("span", "muted small", " " + d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })));
  }
  sec.append(h);
  sec.append(renderNotes(r.notes || "No release notes."));
  return sec;
}

// safeLink makes a link that opens in a new tab, for https addresses only.
function safeLink(href, text, cls) {
  let u;
  try { u = new URL(href); } catch (_) { return null; }
  if (u.protocol !== "https:") return null;
  const a = el("a", cls || null, text);
  a.href = u.href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

// renderNotes turns GitHub release notes (a little Markdown) into elements,
// using text nodes only: headings, bullet lists, paragraphs and the marks inline knows.
function renderNotes(md) {
  const out = el("div", "notes");
  let list = null;
  let para = null;
  for (const raw of md.replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (!line) { list = null; para = null; continue; }
    let m;
    if ((m = line.match(/^#{1,6}\s+(.*)$/))) {
      list = null; para = null;
      const h = el("div", "notes-h");
      inline(h, m[1]);
      out.append(h);
    } else if ((m = line.match(/^[*-]\s+(.*)$/))) {
      para = null;
      if (!list) { list = el("ul"); out.append(list); }
      const li = el("li");
      inline(li, m[1]);
      list.append(li);
    } else {
      list = null;
      if (!para) { para = el("p"); out.append(para); } else para.append(document.createTextNode(" "));
      inline(para, line);
    }
  }
  return out;
}

// inline adds text with **bold**, *italic*, `code`, [named](https://…) and bare
// https links to parent.
function inline(parent, text) {
  const token = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https:\/\/[^\s)]+\)|\*[^*\s][^*]*\*|https:\/\/[^\s)]+)/;
  for (const bit of text.split(token)) {
    if (!bit) continue;
    let m;
    if ((m = bit.match(/^\*\*([^*]+)\*\*$/))) {
      const b = el("strong");
      inline(b, m[1]);
      parent.append(b);
    } else if ((m = bit.match(/^`([^`]+)`$/))) {
      parent.append(el("code", null, m[1]));
    } else if ((m = bit.match(/^\[([^\]]+)\]\((https:\/\/[^\s)]+)\)$/))) {
      parent.append(safeLink(m[2], m[1]) || document.createTextNode(m[1]));
    } else if ((m = bit.match(/^\*([^*\s][^*]*)\*$/))) {
      const i = el("em");
      inline(i, m[1]);
      parent.append(i);
    } else if (bit.startsWith("https://")) {
      parent.append(safeLink(bit, shortLink(bit)) || document.createTextNode(bit));
    } else parent.append(document.createTextNode(bit));
  }
}

// shortLink shows pull requests as #12 and comparisons as v1.2.0...v1.3.0.
function shortLink(href) {
  let m;
  if ((m = href.match(/\/pull\/(\d+)\/?$/))) return "#" + m[1];
  if ((m = href.match(/\/compare\/([^/]+)$/))) return m[1];
  return href;
}

(async function main() {
  wire();
  checkUpdate();
  let saved = {};
  let firstRun = false;
  try {
    firstRun = localStorage.getItem(STORE) === null;
    saved = JSON.parse(localStorage.getItem(STORE) || "null") || {};
  } catch (_) { saved = {}; }
  loadCommunity(false);
  try {
    try { elux = await (await fetch("/elux.json")).json(); } catch (_) { elux = null; }
    const data = await loadSchema(false);
    if (CHANNELS.some(([k]) => k === saved.channel)) { state.channel = saved.channel; $("channel").value = saved.channel; }
    if (saved.version) state.version = saved.version;
    if (saved.format) $("format").value = saved.format;
    if (saved.filename) $("filename").value = saved.filename;
    render(data);
    restoreSelection(saved);
    ready = true;
    save();
    welcome(firstRun);
  } catch (e) {
    $("schemaInfo").textContent = "Could not load the policy reference: " + e.message;
  }
})();
