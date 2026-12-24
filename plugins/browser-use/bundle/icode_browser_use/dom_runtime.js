// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Thin read-only in-page DOM helper executed strictly inside a CDP Isolated World.
// SHA-256 verified (together with dom_write_runtime.js) by the Python driver.
// Model JavaScript NEVER runs inside the page.

(() => {
  "use strict";

  const ALLOW_ATTRS = new Set([
    "id", "class", "name", "type", "role", "href", "src", "alt", "title",
    "action", "method", "target", "formaction",
    "placeholder", "aria-label", "aria-checked", "aria-disabled", "aria-expanded",
    "aria-selected", "aria-controls", "for", "disabled", "readonly", "checked",
    "selected", "tabindex", "min", "max", "step", "colspan", "rowspan",
  ]);
  const MAX_DATA_ATTRS = 8;
  const MAX_TEXT_LEN = 240;
  const MAX_HANDLE_STORE = 2048;

  const store = (globalThis.__icodeV3Store = globalThis.__icodeV3Store || {
    runId: "",
    docEpoch: 0,
    nextId: 1,
    handles: new Map(),
  });

  const STATELESS_OPS = new Set(["tabTitle", "snapshot", "waitCheck"]);

  function resetIfNeeded(runId, docEpoch) {
    if (store.runId !== runId || store.docEpoch !== docEpoch) {
      store.runId = runId;
      store.docEpoch = docEpoch;
      store.handles.clear();
    }
  }

  function isSensitiveInput(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (tag !== "input" && tag !== "textarea") return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (ac.includes("password") || ac.includes("cc-") || ac === "one-time-code") return true;
    const name = ((el.getAttribute("name") || "") + " " + (el.getAttribute("id") || "")).toLowerCase();
    if (/(^|[_\-\s])(password|passwd|secret|cvv|cvc)([_\-\s]|$)/.test(name)) return true;
    return false;
  }

  function isOptionEffectivelyDisabled(opt) {
    if (!opt || opt.nodeType !== 1) return true;
    if (opt.disabled === true) return true;
    let cur = opt.parentElement;
    while (cur && cur.tagName) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "optgroup" && cur.disabled === true) return true;
      if (tag === "select") break;
      cur = cur.parentElement;
    }
    return false;
  }

  function safeAttrName(name) {
    const lower = String(name || "").toLowerCase();
    if (lower.startsWith("data-")) return lower;
    if (ALLOW_ATTRS.has(lower)) return lower;
    return "";
  }

  function safeValue(el) {
    if (!el || el.nodeType !== 1) return null;
    if (isSensitiveInput(el)) return "[REDACTED]";
    if ("value" in el && typeof el.value === "string") return el.value;
    return el.getAttribute("value");
  }

  function registerHandle(el) {
    if (store.handles.size >= MAX_HANDLE_STORE) {
      return { ok: false, error: "handle_limit_exceeded" };
    }
    const id = store.nextId++;
    store.handles.set(id, el);
    return { ok: true, handle: id };
  }

  function resolveScope(scopeHandle) {
    if (scopeHandle === null || scopeHandle === undefined) {
      return { ok: true, node: document };
    }
    const el = store.handles.get(scopeHandle);
    if (!el) return { ok: false, mutated: false, error: "stale_node", message: "Unknown or expired node handle." };
    if (!el.isConnected) {
      return { ok: false, mutated: false, error: "stale_node", message: "Node is disconnected from document." };
    }
    return { ok: true, node: el };
  }

  function detectBoundaries(root) {
    const hasFrames = Boolean(root.querySelector && root.querySelector("iframe, frame"));
    let hasShadowRoots = false;
    let scanComplete = true;
    try {
      const walker = document.createTreeWalker(
        root === document ? document.documentElement || document : root,
        NodeFilter.SHOW_ELEMENT
      );
      let cur = walker.currentNode;
      while (cur) {
        if (cur.shadowRoot) {
          hasShadowRoots = true;
          break;
        }
        cur = walker.nextNode();
      }
    } catch (_) {
      hasShadowRoots = false;
      scanComplete = false;
    }
    return { hasFrames, hasShadowRoots, scanComplete };
  }

  function clampInt(raw, defaultVal, minVal, maxVal) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return defaultVal;
    return Math.max(minVal, Math.min(maxVal, Math.trunc(n)));
  }

  function isVisibleBox(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
      if (typeof el.checkVisibility === "function") return Boolean(el.checkVisibility());
      return !el.hidden;
    } catch (_) {
      return !el.hidden;
    }
  }

  function isVisibleForSnapshot(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
      if (st.display !== "contents") {
        if (typeof el.checkVisibility === "function") return Boolean(el.checkVisibility());
        return !el.hidden;
      }
      if (st.contentVisibility === "hidden") return false;
      let anc = el.parentElement;
      while (anc && anc.nodeType === 1) {
        const ast = getComputedStyle(anc);
        if (ast.display === "none" || ast.contentVisibility === "hidden") return false;
        if (ast.display !== "contents" && typeof anc.checkVisibility === "function" && !anc.checkVisibility()) return false;
        anc = anc.parentElement;
      }
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        if (node.nodeType === 1) {
          if (isVisibleBox(node)) return true;
        } else if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) {
          const parent = node.parentElement;
          if (parent) {
            const pst = getComputedStyle(parent);
            if (pst.display !== "none" && pst.visibility !== "hidden" && pst.visibility !== "collapse") {
              const range = document.createRange();
              range.selectNodeContents(node);
              const rect = range.getBoundingClientRect();
              if (rect.width > 0 || rect.height > 0) return true;
            }
          }
        }
        node = walker.nextNode();
      }
      return false;
    } catch (_) {
      return !el.hidden;
    }
  }

  function snapshot(opts) {
    const limit = clampInt(opts && opts.limit, 80, 1, 200);
    const rootCss = opts && opts.rootCss ? String(opts.rootCss) : "";
    let root = document;
    if (rootCss) {
      let matched;
      try {
        matched = document.querySelectorAll(rootCss);
      } catch (err) {
        return { ok: false, error: "invalid_input", message: "Invalid rootCss selector: " + String(err) };
      }
      if (matched.length === 0) return { ok: false, error: "not_found", message: "rootCss matched 0 elements." };
      if (matched.length > 1) {
        return { ok: false, error: "ambiguous", message: "rootCss matched " + matched.length + " elements." };
      }
      root = matched[0];
    }

    const bounds = detectBoundaries(root);
    const selector = "a,button,input,select,textarea,h1,h2,h3,table,tr,article,section,ul,ol,li,[role],[data-product-id],[data-row]";
    const all = root.querySelectorAll ? root.querySelectorAll(selector) : [];
    const items = [];
    let eligible = 0;
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (!isVisibleForSnapshot(el)) continue;
      eligible += 1;
      if (items.length >= limit) continue;
      const tag = el.tagName.toLowerCase();
      const cls = el.className && typeof el.className === "string"
        ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 6)
        : [];
      const dataAttrs = {};
      let dataCount = 0;
      if (el.attributes) {
        for (let a = 0; a < el.attributes.length && dataCount < MAX_DATA_ATTRS; a += 1) {
          const attr = el.attributes[a];
          if (attr.name && attr.name.toLowerCase().startsWith("data-")) {
            dataAttrs[attr.name] = String(attr.value || "").slice(0, 80);
            dataCount += 1;
          }
        }
      }
      const role = el.getAttribute("role") || "";
      const name = (el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("title") || "").slice(0, 120);
      let rawText = "";
      if (tag === "input" || tag === "textarea") {
        rawText = isSensitiveInput(el) ? "[REDACTED]" : String(el.value || "").slice(0, MAX_TEXT_LEN);
      } else {
        rawText = String(el.textContent || "").trim().slice(0, MAX_TEXT_LEN);
      }
      const disabled = globalThis.__icodeV3Internal.isDisabledEl(el);
      const type = (el.getAttribute("type") || "").toLowerCase();
      const checked = (tag === "input" && (type === "checkbox" || type === "radio")) ? Boolean(el.checked) : null;
      items.push({
        tag,
        id: el.id || "",
        classes: cls,
        role,
        name,
        dataAttrs,
        text: rawText,
        disabled,
        checked,
      });
    }
    return {
      ok: true,
      value: {
        url: String(location.href || ""),
        title: String(document.title || ""),
        complete: bounds.scanComplete && eligible <= limit,
        hasFrames: bounds.hasFrames,
        hasShadowRoots: bounds.hasShadowRoots,
        items,
      },
    };
  }

  function queryOne(scopeHandle, css) {
    const scope = resolveScope(scopeHandle);
    if (!scope.ok) return scope;
    let nodes;
    try {
      nodes = scope.node.querySelectorAll(String(css || ""));
    } catch (err) {
      return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) };
    }
    if (nodes.length === 0) return { ok: false, error: "not_found", message: "Selector matched 0 elements." };
    if (nodes.length > 1) {
      return { ok: false, error: "ambiguous", message: "Selector matched " + nodes.length + " elements.", count: nodes.length };
    }
    const reg = registerHandle(nodes[0]);
    if (!reg.ok) return reg;
    return { ok: true, value: { handle: reg.handle } };
  }

  function queryAll(scopeHandle, css, opts) {
    const scope = resolveScope(scopeHandle);
    if (!scope.ok) return scope;
    const limit = clampInt(opts && opts.limit, 60, 1, 200);
    const offset = clampInt(opts && opts.offset, 0, 0, 100000);
    let nodes;
    try {
      nodes = scope.node.querySelectorAll(String(css || ""));
    } catch (err) {
      return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) };
    }
    const total = nodes.length;
    const end = Math.min(total, offset + limit);
    const handles = [];
    for (let i = offset; i < end; i += 1) {
      const reg = registerHandle(nodes[i]);
      if (!reg.ok) return { ok: false, error: reg.error, message: "Handle store capacity exceeded." };
      handles.push(reg.handle);
    }
    return { ok: true, value: { handles, total, complete: end >= total } };
  }

  function extractField(rowEl, expr) {
    const raw = String(expr || "").trim();
    if (raw === "$text") return rowEl.textContent === null ? "" : String(rowEl.textContent);
    if (raw === "$value") return safeValue(rowEl);
    if (raw === "$checked") return Boolean(rowEl.checked);
    if (raw.startsWith("@")) {
      const name = safeAttrName(raw.slice(1));
      if (!name) return null;
      if (name === "value" && isSensitiveInput(rowEl)) return "[REDACTED]";
      return rowEl.getAttribute(name);
    }
    const sep = raw.indexOf("::");
    const css = sep >= 0 ? raw.slice(0, sep).trim() : raw;
    const suffix = sep >= 0 ? raw.slice(sep + 2).trim() : "$text";
    let target = null;
    try {
      target = rowEl.querySelector(css);
    } catch (err) {
      throw new Error("Invalid field selector: " + css);
    }
    if (!target) return null;
    return extractField(target, suffix);
  }

  function queryFields(scopeHandle, css, spec, opts) {
    const scope = resolveScope(scopeHandle);
    if (!scope.ok) return scope;
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      return { ok: false, error: "invalid_input", message: "spec must be a plain object mapping field names to selectors." };
    }
    const keys = Object.keys(spec);
    if (keys.length === 0 || keys.length > 32) {
      return { ok: false, error: "invalid_input", message: "spec must contain between 1 and 32 fields." };
    }
    const limit = clampInt(opts && opts.limit, 200, 1, 500);
    const offset = clampInt(opts && opts.offset, 0, 0, 100000);
    let nodes;
    try {
      nodes = scope.node.querySelectorAll(String(css || ""));
    } catch (err) {
      return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) };
    }
    const total = nodes.length;
    const end = Math.min(total, offset + limit);
    const rows = [];
    for (let i = offset; i < end; i += 1) {
      const el = nodes[i];
      const row = {};
      try {
        for (let k = 0; k < keys.length; k += 1) {
          const key = keys[k];
          row[key] = extractField(el, spec[key]);
        }
      } catch (err) {
        return { ok: false, error: "invalid_input", message: String(err && err.message ? err.message : err) };
      }
      rows.push(row);
    }
    return { ok: true, value: { rows, total, complete: end >= total } };
  }

  function nodeRead(handleId, readOp, arg) {
    const scope = resolveScope(handleId);
    if (!scope.ok) return scope;
    const el = scope.node;
    if (readOp === "text") {
      return { ok: true, value: el.textContent === null ? "" : String(el.textContent) };
    }
    if (readOp === "attr") {
      const name = safeAttrName(arg && arg.name);
      if (!name) return { ok: false, error: "policy_denied", message: "Attribute is not in the read allowlist." };
      if (name === "value" && isSensitiveInput(el)) return { ok: true, value: "[REDACTED]" };
      return { ok: true, value: el.getAttribute(name) };
    }
    if (readOp === "value") return { ok: true, value: safeValue(el) };
    if (readOp === "checked") return { ok: true, value: Boolean(el.checked) };
    if (readOp === "options") {
      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      if (tag !== "select") {
        return { ok: false, error: "invalid_input", message: "options() is only supported on <select> elements." };
      }
      const list = [];
      for (let i = 0; i < el.options.length; i += 1) {
        const opt = el.options[i];
        list.push({
          value: String(opt.value),
          label: String(opt.label || opt.textContent || ""),
          selected: Boolean(opt.selected),
          disabled: isOptionEffectivelyDisabled(opt),
        });
      }
      return { ok: true, value: list };
    }
    return { ok: false, error: "invalid_input", message: "Unsupported read op: " + String(readOp) };
  }

  function waitCheck(payload) {
    const internal = globalThis.__icodeV3Internal;
    const css = String((payload && payload.css) || "");
    const state = String((payload && payload.state) || "visible");
    if (!["attached", "visible", "enabled", "editable"].includes(state)) {
      return { ok: false, error: "invalid_input", message: "Unsupported waitFor state: " + state };
    }
    let nodes;
    try {
      nodes = document.querySelectorAll(css);
    } catch (err) {
      return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) };
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (state === "attached") return { ok: true, value: { ready: true } };
      if (!isVisibleBox(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (state === "visible") return { ok: true, value: { ready: true } };
      if (state === "enabled" && !internal.isDisabledEl(el)) return { ok: true, value: { ready: true } };
      if (state === "editable" && internal.isEditableEl(el)) return { ok: true, value: { ready: true } };
    }
    return { ok: true, value: { ready: false } };
  }

  globalThis.__icodeV3Internal = {
    store,
    resetIfNeeded,
    resolveScope,
    isSensitiveInput,
    isOptionEffectivelyDisabled,
    isDisabledEl: (el) => {
      if (!el || el.nodeType !== 1) return true;
      if (el.disabled === true || String(el.getAttribute("aria-disabled") || "").toLowerCase() === "true") return true;
      return Boolean(el.matches && el.matches(":disabled"));
    },
    isEditableEl: () => false,
  };

  globalThis.__icodeV3Call = function(req) {
    if (!req || typeof req !== "object") {
      return { ok: false, error: "protocol_error", message: "Invalid DOM runtime request." };
    }
    const op = String(req.op || "");
    if (!STATELESS_OPS.has(op)) {
      resetIfNeeded(String(req.runId || ""), Number(req.docEpoch || 0));
    }
    const payload = req.payload || {};
    if (op === "tabTitle") return { ok: true, value: String(document.title || "") };
    if (op === "snapshot") return snapshot(payload);
    if (op === "one") return queryOne(payload.scope, payload.css);
    if (op === "queryAll") return queryAll(payload.scope, payload.css, payload);
    if (op === "queryFields") return queryFields(payload.scope, payload.css, payload.spec, payload);
    if (op === "nodeRead") return nodeRead(payload.handle, payload.readOp, payload.arg);
    if (op === "waitCheck") return waitCheck(payload);
    if (op === "clear") {
      store.handles.clear();
      return { ok: true, value: null };
    }
    if (typeof globalThis.__icodeV3CallWrite === "function") {
      return globalThis.__icodeV3CallWrite(op, payload);
    }
    return { ok: false, error: "invalid_input", message: "Unknown DOM runtime op: " + op };
  };
})();
