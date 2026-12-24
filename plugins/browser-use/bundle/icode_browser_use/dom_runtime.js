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

  const pg = (proto, prop) => { const d = proto ? Object.getOwnPropertyDescriptor(proto, prop) : null; return d && typeof d.get === "function" ? d.get : null; };
  const pm = (proto, prop) => (proto && typeof proto[prop] === "function" ? proto[prop] : null);
  const nodeTypeGet = pg(Node.prototype, "nodeType"), nodeConnectedGet = pg(Node.prototype, "isConnected");
  const nodeParentElGet = pg(Node.prototype, "parentElement"), nodeTextGet = pg(Node.prototype, "textContent");
  const nodeContainsFn = pm(Node.prototype, "contains");
  const elTagNameGet = pg(Element.prototype, "tagName"), elNsGet = pg(Element.prototype, "namespaceURI");
  const elIdGet = pg(Element.prototype, "id"), elClassNameGet = pg(Element.prototype, "className");
  const elAttrsGet = pg(Element.prototype, "attributes"), elShadowRootGet = pg(Element.prototype, "shadowRoot");
  const elGetAttr = pm(Element.prototype, "getAttribute"), elHasAttr = pm(Element.prototype, "hasAttribute");
  const elGetAttrNS = pm(Element.prototype, "getAttributeNS"), elMatches = pm(Element.prototype, "matches");
  const elClosest = pm(Element.prototype, "closest");
  const elQSA = pm(Element.prototype, "querySelectorAll"), elQS = pm(Element.prototype, "querySelector");
  const docQSA = pm(Document.prototype, "querySelectorAll"), docQS = pm(Document.prototype, "querySelector");
  const elRectFn = pm(Element.prototype, "getBoundingClientRect"), elCheckVisFn = pm(Element.prototype, "checkVisibility");
  const htmlHiddenGet = pg(HTMLElement.prototype, "hidden"), htmlEditableGet = pg(HTMLElement.prototype, "isContentEditable");
  const inpValueGet = pg(HTMLInputElement.prototype, "value"), inpCheckedGet = pg(HTMLInputElement.prototype, "checked");
  const inpDisabledGet = pg(HTMLInputElement.prototype, "disabled");
  const taValueGet = pg(HTMLTextAreaElement.prototype, "value"), taDisabledGet = pg(HTMLTextAreaElement.prototype, "disabled");
  const selValueGet = pg(HTMLSelectElement.prototype, "value"), selOptionsGet = pg(HTMLSelectElement.prototype, "options");
  const selDisabledGet = pg(HTMLSelectElement.prototype, "disabled");
  const optDisabledGet = pg(HTMLOptionElement.prototype, "disabled"), optValueGet = pg(HTMLOptionElement.prototype, "value");
  const optLabelGet = pg(HTMLOptionElement.prototype, "label"), optSelectedGet = pg(HTMLOptionElement.prototype, "selected");
  const optGrpDisabledGet = pg(HTMLOptGroupElement.prototype, "disabled");
  const btnDisabledGet = pg(HTMLButtonElement.prototype, "disabled");

  const isNodeObj = (n) => Boolean(n && n instanceof Node && nodeTypeGet);
  const safeNodeType = (n) => (isNodeObj(n) ? nodeTypeGet.call(n) : 0);
  const isElem = (n) => safeNodeType(n) === 1;
  const safeTag = (el) => (isElem(el) && elTagNameGet ? String(elTagNameGet.call(el) || "").toLowerCase() : "");
  const safeNs = (el) => (isElem(el) && elNsGet ? String(elNsGet.call(el) || "") : "");
  const safeId = (el) => (isElem(el) && elIdGet ? String(elIdGet.call(el) || "") : "");
  const safeClass = (el) => {
    if (!isElem(el) || !elClassNameGet) return "";
    const raw = elClassNameGet.call(el);
    return typeof raw === "string" ? raw : "";
  };
  const safeAttrs = (el) => (isElem(el) && elAttrsGet ? elAttrsGet.call(el) : null);
  const safeGetAttr = (el, name) => (isElem(el) && elGetAttr ? elGetAttr.call(el, name) : null);
  const safeHasAttr = (el, name) => Boolean(isElem(el) && elHasAttr && elHasAttr.call(el, name));
  const safeGetAttrNS = (el, ns, name) => (isElem(el) && elGetAttrNS ? elGetAttrNS.call(el, ns, name) : null);
  const safeMatches = (el, sel) => Boolean(isElem(el) && elMatches && elMatches.call(el, sel));
  const safeClosest = (el, sel) => (isElem(el) && elClosest ? elClosest.call(el, sel) : null);
  const safeText = (n) => {
    if (!isNodeObj(n) || !nodeTextGet) return "";
    const t = nodeTextGet.call(n);
    return t === null || t === undefined ? "" : String(t);
  };
  const safeParentEl = (n) => (isNodeObj(n) && nodeParentElGet ? nodeParentElGet.call(n) : null);
  const safeConnected = (n) => Boolean(isNodeObj(n) && nodeConnectedGet && nodeConnectedGet.call(n));
  const safeContains = (parent, child) => Boolean(isNodeObj(parent) && isNodeObj(child) && nodeContainsFn && nodeContainsFn.call(parent, child));
  const safeRect = (el) => (isElem(el) && elRectFn ? elRectFn.call(el) : { width: 0, height: 0, left: 0, top: 0 });
  const safeHidden = (el) => Boolean(isElem(el) && htmlHiddenGet && htmlHiddenGet.call(el));
  const safeContentEditable = (el) => Boolean(isElem(el) && htmlEditableGet && htmlEditableGet.call(el));
  const safeQSA = (node, css) => (node === document ? docQSA.call(node, css) : elQSA.call(node, css));
  const safeQS = (node, css) => (node === document ? docQS.call(node, css) : elQS.call(node, css));

  function resetIfNeeded(runId, docEpoch) {
    if (store.runId !== runId || store.docEpoch !== docEpoch) {
      store.runId = runId;
      store.docEpoch = docEpoch;
      store.handles.clear();
    }
  }

  function isSensitiveInput(el) {
    if (!isElem(el)) return false;
    const tag = safeTag(el);
    if (tag !== "input" && tag !== "textarea") return false;
    const type = String(safeGetAttr(el, "type") || "").toLowerCase();
    if (type === "password") return true;
    const ac = String(safeGetAttr(el, "autocomplete") || "").toLowerCase();
    if (ac.includes("password") || ac.includes("cc-") || ac === "one-time-code") return true;
    const name = (String(safeGetAttr(el, "name") || "") + " " + String(safeGetAttr(el, "id") || "")).toLowerCase();
    if (/(^|[_\-\s])(password|passwd|secret|cvv|cvc)([_\-\s]|$)/.test(name)) return true;
    return false;
  }

  function isOptionEffectivelyDisabled(opt) {
    if (!isElem(opt)) return true;
    if (optDisabledGet && optDisabledGet.call(opt) === true) return true;
    let cur = safeParentEl(opt);
    while (cur && isElem(cur)) {
      const tag = safeTag(cur);
      if (tag === "optgroup" && optGrpDisabledGet && optGrpDisabledGet.call(cur) === true) return true;
      if (tag === "select") break;
      cur = safeParentEl(cur);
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
    if (!isElem(el)) return null;
    if (isSensitiveInput(el)) return "[REDACTED]";
    const tag = safeTag(el);
    if (tag === "input" && inpValueGet) return String(inpValueGet.call(el));
    if (tag === "textarea" && taValueGet) return String(taValueGet.call(el));
    if (tag === "select" && selValueGet) return String(selValueGet.call(el));
    if (tag === "option" && optValueGet) return String(optValueGet.call(el));
    return safeGetAttr(el, "value");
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
    if (!safeConnected(el)) {
      return { ok: false, mutated: false, error: "stale_node", message: "Node is disconnected from document." };
    }
    return { ok: true, node: el };
  }

  function detectBoundaries(root) {
    let hasFrames = false;
    try { hasFrames = Boolean(safeQS(root, "iframe, frame")); } catch (_) { hasFrames = false; }
    let hasShadowRoots = false;
    let scanComplete = true;
    try {
      const walker = document.createTreeWalker(
        root === document ? document.documentElement || document : root,
        NodeFilter.SHOW_ELEMENT
      );
      let cur = walker.currentNode;
      while (cur) {
        if (isElem(cur) && elShadowRootGet && elShadowRootGet.call(cur)) {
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

  function hasHiddenBoxedAncestor(node, stopEl) {
    let anc = safeParentEl(node);
    while (anc && anc !== stopEl && isElem(anc)) {
      const ast = getComputedStyle(anc);
      if (ast.display === "none") return true;
      if (ast.display !== "contents" && (ast.contentVisibility === "hidden" || (elCheckVisFn && !elCheckVisFn.call(anc)))) return true;
      anc = safeParentEl(anc);
    }
    return false;
  }

  function isRenderedBox(el) {
    if (!isElem(el)) return false;
    const tag = safeTag(el);
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.display === "contents" || st.visibility === "hidden" || st.visibility === "collapse" || st.contentVisibility === "hidden") return false;
    if (elCheckVisFn && !elCheckVisFn.call(el)) return false;
    const r = safeRect(el);
    return r.width > 0 && r.height > 0;
  }

  function isElementVisible(el) {
    if (!isElem(el)) return false;
    const tag = safeTag(el);
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === "none") return false;
      if (st.display !== "contents") return isRenderedBox(el);
      if (hasHiddenBoxedAncestor(el, null)) return false;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const nt = safeNodeType(node);
        if (nt === 1) {
          if (isRenderedBox(node)) return true;
        } else if (nt === 3 && node.nodeValue && node.nodeValue.trim()) {
          const parent = safeParentEl(node);
          if (parent && isElem(parent)) {
            const pst = getComputedStyle(parent);
            if (
              pst.display !== "none" &&
              pst.visibility !== "hidden" &&
              pst.visibility !== "collapse" &&
              (pst.display === "contents" || isRenderedBox(parent)) &&
              !hasHiddenBoxedAncestor(parent, el)
            ) {
              const range = document.createRange();
              range.selectNodeContents(node);
              const rect = range.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) return true;
            }
          }
        }
        node = walker.nextNode();
      }
      return false;
    } catch (_) {
      return !safeHidden(el);
    }
  }

  function snapshot(opts) {
    const limit = clampInt(opts && opts.limit, 80, 1, 200);
    const rootCss = opts && opts.rootCss ? String(opts.rootCss) : "";
    let root = document;
    if (rootCss) {
      let matched;
      try {
        matched = safeQSA(document, rootCss);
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
    const all = safeQSA(root, selector);
    const items = [];
    let eligible = 0;
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (!isElementVisible(el)) continue;
      eligible += 1;
      if (items.length >= limit) continue;
      const tag = safeTag(el);
      const rawClass = safeClass(el);
      const cls = rawClass ? rawClass.trim().split(/\s+/).filter(Boolean).slice(0, 6) : [];
      const dataAttrs = {};
      let dataCount = 0;
      const attrs = safeAttrs(el);
      if (attrs) {
        for (let a = 0; a < attrs.length && dataCount < MAX_DATA_ATTRS; a += 1) {
          const attr = attrs[a];
          if (attr && attr.name && attr.name.toLowerCase().startsWith("data-")) {
            dataAttrs[attr.name] = String(attr.value || "").slice(0, 80);
            dataCount += 1;
          }
        }
      }
      const role = safeGetAttr(el, "role") || "";
      const name = (safeGetAttr(el, "aria-label") || safeGetAttr(el, "name") || safeGetAttr(el, "title") || "").slice(0, 120);
      let rawText = "";
      if (tag === "input" || tag === "textarea") {
        rawText = isSensitiveInput(el) ? "[REDACTED]" : String(safeValue(el) || "").slice(0, MAX_TEXT_LEN);
      } else {
        rawText = safeText(el).trim().slice(0, MAX_TEXT_LEN);
      }
      const disabled = globalThis.__icodeV3Internal.isDisabledEl(el);
      const type = String(safeGetAttr(el, "type") || "").toLowerCase();
      const checked = (tag === "input" && (type === "checkbox" || type === "radio")) ? Boolean(inpCheckedGet && inpCheckedGet.call(el)) : null;
      items.push({
        tag,
        id: safeId(el),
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
      nodes = safeQSA(scope.node, String(css || ""));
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
      nodes = safeQSA(scope.node, String(css || ""));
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
    if (raw === "$text") return safeText(rowEl);
    if (raw === "$value") return safeValue(rowEl);
    if (raw === "$checked") return safeTag(rowEl) === "input" && inpCheckedGet ? Boolean(inpCheckedGet.call(rowEl)) : false;
    if (raw.startsWith("@")) {
      const name = safeAttrName(raw.slice(1));
      if (!name) return null;
      if (name === "value" && isSensitiveInput(rowEl)) return "[REDACTED]";
      return safeGetAttr(rowEl, name);
    }
    const sep = raw.indexOf("::");
    const css = sep >= 0 ? raw.slice(0, sep).trim() : raw;
    const suffix = sep >= 0 ? raw.slice(sep + 2).trim() : "$text";
    let target = null;
    try {
      target = safeQS(rowEl, css);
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
      nodes = safeQSA(scope.node, String(css || ""));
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
      return { ok: true, value: safeText(el) };
    }
    if (readOp === "attr") {
      const name = safeAttrName(arg && arg.name);
      if (!name) return { ok: false, error: "policy_denied", message: "Attribute is not in the read allowlist." };
      if (name === "value" && isSensitiveInput(el)) return { ok: true, value: "[REDACTED]" };
      return { ok: true, value: safeGetAttr(el, name) };
    }
    if (readOp === "value") return { ok: true, value: safeValue(el) };
    if (readOp === "checked") return { ok: true, value: safeTag(el) === "input" && inpCheckedGet ? Boolean(inpCheckedGet.call(el)) : false };
    if (readOp === "options") {
      const tag = safeTag(el);
      if (tag !== "select") {
        return { ok: false, error: "invalid_input", message: "options() is only supported on <select> elements." };
      }
      const opts = selOptionsGet ? selOptionsGet.call(el) : [];
      const list = [];
      for (let i = 0; i < opts.length; i += 1) {
        const opt = opts[i];
        list.push({
          value: String(optValueGet ? optValueGet.call(opt) : ""),
          label: String((optLabelGet ? optLabelGet.call(opt) : "") || safeText(opt) || ""),
          selected: Boolean(optSelectedGet && optSelectedGet.call(opt)),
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
      nodes = safeQSA(document, css);
    } catch (err) {
      return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) };
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (state === "attached") return { ok: true, value: { ready: true } };
      if (!isRenderedBox(el)) continue;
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
    dom: {
      pg, pm, isElem, safeTag, safeNs, safeGetAttr, safeHasAttr, safeGetAttrNS,
      safeMatches, safeClosest, safeText, safeParentEl, safeConnected,
      safeContains, safeRect, safeContentEditable, safeQS,
    },
    isDisabledEl: (el) => {
      if (!isElem(el)) return true;
      const t = safeTag(el);
      const dg = t === "button" ? btnDisabledGet : t === "input" ? inpDisabledGet : t === "select" ? selDisabledGet : t === "textarea" ? taDisabledGet : null;
      if (dg && dg.call(el) === true) return true;
      if (String(safeGetAttr(el, "aria-disabled") || "").toLowerCase() === "true") return true;
      return safeMatches(el, ":disabled");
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
