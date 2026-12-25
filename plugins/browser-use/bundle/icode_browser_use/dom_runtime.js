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
  const optCtor = (name) => (typeof globalThis[name] === "function" ? globalThis[name] : null);
  const [nodeTypeGet, nodeConnectedGet, nodeParentElGet, nodeTextGet, nodeChildNodesGet, nodeContainsFn] = [
    pg(Node.prototype, "nodeType"), pg(Node.prototype, "isConnected"), pg(Node.prototype, "parentElement"),
    pg(Node.prototype, "textContent"), pg(Node.prototype, "childNodes"), pm(Node.prototype, "contains"),
  ];
  const [elTagNameGet, elNsGet, elIdGet, elClassNameGet, elAttrsGet, elShadowRootGet] = [
    pg(Element.prototype, "tagName"), pg(Element.prototype, "namespaceURI"), pg(Element.prototype, "id"),
    pg(Element.prototype, "className"), pg(Element.prototype, "attributes"), pg(Element.prototype, "shadowRoot"),
  ];
  const [elGetAttr, elHasAttr, elGetAttrNS, elMatches, elClosest, elQSA, elQS, docQSA, docQS, elRectFn, elCheckVisFn] = [
    pm(Element.prototype, "getAttribute"), pm(Element.prototype, "hasAttribute"), pm(Element.prototype, "getAttributeNS"),
    pm(Element.prototype, "matches"), pm(Element.prototype, "closest"), pm(Element.prototype, "querySelectorAll"),
    pm(Element.prototype, "querySelector"), pm(Document.prototype, "querySelectorAll"), pm(Document.prototype, "querySelector"),
    pm(Element.prototype, "getBoundingClientRect"), pm(Element.prototype, "checkVisibility"),
  ];
  const [htmlHiddenGet, htmlEditableGet] = [pg(HTMLElement.prototype, "hidden"), pg(HTMLElement.prototype, "isContentEditable")];
  const [inpValueGet, inpCheckedGet, inpDisabledGet, inpTypeGet, inpReadOnlyGet] = [
    pg(HTMLInputElement.prototype, "value"), pg(HTMLInputElement.prototype, "checked"), pg(HTMLInputElement.prototype, "disabled"),
    pg(HTMLInputElement.prototype, "type"), pg(HTMLInputElement.prototype, "readOnly"),
  ];
  const [taValueGet, taDisabledGet, taReadOnlyGet] = [pg(HTMLTextAreaElement.prototype, "value"), pg(HTMLTextAreaElement.prototype, "disabled"), pg(HTMLTextAreaElement.prototype, "readOnly")];
  const [selValueGet, selOptionsGet, selDisabledGet] = [pg(HTMLSelectElement.prototype, "value"), pg(HTMLSelectElement.prototype, "options"), pg(HTMLSelectElement.prototype, "disabled")];
  const [optDisabledGet, optValueGet, optLabelGet, optSelectedGet] = [pg(HTMLOptionElement.prototype, "disabled"), pg(HTMLOptionElement.prototype, "value"), pg(HTMLOptionElement.prototype, "label"), pg(HTMLOptionElement.prototype, "selected")];
  const [optGrpDisabledGet, fsDisabledGet, btnDisabledGet, btnValueGet] = [pg(HTMLOptGroupElement.prototype, "disabled"), pg(HTMLFieldSetElement.prototype, "disabled"), pg(HTMLButtonElement.prototype, "disabled"), pg(HTMLButtonElement.prototype, "value")];
  const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden"]);
  const VALUE_GETTERS = [
    [HTMLInputElement, inpValueGet], [HTMLTextAreaElement, taValueGet], [HTMLSelectElement, selValueGet],
    [HTMLOptionElement, optValueGet], [HTMLButtonElement, btnValueGet],
    ...["HTMLOutputElement", "HTMLDataElement", "HTMLMeterElement", "HTMLProgressElement", "HTMLParamElement", "HTMLLIElement"]
      .map((n) => { const c = optCtor(n); return [c, c ? pg(c.prototype, "value") : null]; }),
  ];
  const DISABLED_GETTERS = [
    [HTMLButtonElement, btnDisabledGet], [HTMLInputElement, inpDisabledGet], [HTMLSelectElement, selDisabledGet],
    [HTMLTextAreaElement, taDisabledGet], [HTMLOptionElement, optDisabledGet],
    [HTMLOptGroupElement, optGrpDisabledGet], [HTMLFieldSetElement, fsDisabledGet],
  ];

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
  const safeChildNodes = (n) => (isNodeObj(n) && nodeChildNodesGet ? nodeChildNodesGet.call(n) : null);
  const safeParentEl = (n) => (isNodeObj(n) && nodeParentElGet ? nodeParentElGet.call(n) : null);
  const safeConnected = (n) => Boolean(isNodeObj(n) && nodeConnectedGet && nodeConnectedGet.call(n));
  const safeContains = (parent, child) => Boolean(isNodeObj(parent) && isNodeObj(child) && nodeContainsFn && nodeContainsFn.call(parent, child));
  const safeRect = (el) => (isElem(el) && elRectFn ? elRectFn.call(el) : { width: 0, height: 0, left: 0, top: 0 });
  const safeHidden = (el) => Boolean(el instanceof HTMLElement && htmlHiddenGet && htmlHiddenGet.call(el));
  const safeContentEditable = (el) => Boolean(el instanceof HTMLElement && htmlEditableGet && htmlEditableGet.call(el));
  const safeChecked = (el) => Boolean(el instanceof HTMLInputElement && inpCheckedGet && inpCheckedGet.call(el));
  const safeQSA = (node, css) => (node === document ? docQSA.call(node, css) : elQSA.call(node, css));
  const safeQS = (node, css) => (node === document ? docQS.call(node, css) : elQS.call(node, css));

  function isDisabledEl(el) {
    if (!isElem(el)) return true;
    for (let i = 0; i < DISABLED_GETTERS.length; i += 1) {
      const [ctor, getter] = DISABLED_GETTERS[i];
      if (getter && el instanceof ctor && getter.call(el) === true) return true;
    }
    if (String(safeGetAttr(el, "aria-disabled") || "").toLowerCase() === "true") return true;
    return safeMatches(el, ":disabled");
  }

  function classifyEditableTarget(el) {
    if (!isElem(el) || isDisabledEl(el)) return "unsupported";
    if (el instanceof HTMLTextAreaElement) return taReadOnlyGet && taReadOnlyGet.call(el) ? "unsupported" : "native_text";
    if (el instanceof HTMLInputElement) {
      if (inpReadOnlyGet && inpReadOnlyGet.call(el)) return "unsupported";
      const t = String(inpTypeGet ? inpTypeGet.call(el) : "text").toLowerCase();
      return NON_TEXT_INPUT_TYPES.has(t) ? "unsupported" : "native_text";
    }
    if (el instanceof HTMLElement && safeContentEditable(el)) {
      if (el instanceof HTMLSelectElement || el instanceof HTMLButtonElement || el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement || el instanceof HTMLFieldSetElement) return "unsupported";
      const p = safeParentEl(el);
      if (p && safeContentEditable(p)) return "unsupported";
      const kids = safeChildNodes(el);
      if (!kids) return "unsupported";
      for (let i = 0; i < kids.length; i += 1) {
        if (safeNodeType(kids[i]) !== 3) return "unsupported";
      }
      return "simple_text_host";
    }
    return "unsupported";
  }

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
    for (let i = 0; i < VALUE_GETTERS.length; i += 1) {
      const [ctor, getter] = VALUE_GETTERS[i];
      if (ctor && getter && el instanceof ctor) return String(getter.call(el));
    }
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
    try {
      const rootTag = root !== document ? safeTag(root) : "";
      hasFrames = rootTag === "iframe" || rootTag === "frame" || Boolean(safeQS(root, "iframe, frame"));
    } catch (_) { hasFrames = false; }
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

  function parseOffset(raw) {
    if (raw === undefined) return { ok: true, value: 0 };
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      return { ok: false, error: "invalid_input", message: "offset must be a non-negative safe integer." };
    }
    return { ok: true, value: raw };
  }

  const skipsOwnContents = (st) => st.contentVisibility === "hidden" && st.display !== "contents" && st.display !== "inline";

  function hasHiddenBoxedAncestor(node, stopEl) {
    let anc = safeParentEl(node);
    while (anc && anc !== stopEl && isElem(anc)) {
      const ast = getComputedStyle(anc);
      if (ast.display === "none" || skipsOwnContents(ast)) return true;
      if (ast.display !== "contents" && elCheckVisFn && !elCheckVisFn.call(anc)) return true;
      anc = safeParentEl(anc);
    }
    return false;
  }

  function isRenderedBox(el) {
    if (!isElem(el)) return false;
    const tag = safeTag(el);
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.display === "contents" || st.visibility === "hidden" || st.visibility === "collapse" || skipsOwnContents(st)) return false;
    if (elCheckVisFn && !elCheckVisFn.call(el)) return false;
    const r = safeRect(el);
    return r.width > 0 && r.height > 0;
  }

  function isElementVisible(el, budget) {
    if (!isElem(el)) return false;
    const tag = safeTag(el);
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === "none" || skipsOwnContents(st)) return false;
      if (st.display !== "contents" && isRenderedBox(el)) return true;
      if (hasHiddenBoxedAncestor(el, null)) return false;
      if (st.display !== "contents" && elCheckVisFn && !elCheckVisFn.call(el)) return false;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        if (budget) {
          budget.steps -= 1;
          if (budget.steps <= 0) { budget.exhausted = true; return false; }
        }
        const nt = safeNodeType(node);
        if (nt === 1) {
          if (isRenderedBox(node) && !hasHiddenBoxedAncestor(node, el)) return true;
        } else if (nt === 3 && node.nodeValue && node.nodeValue.trim()) {
          const parent = safeParentEl(node);
          if (parent && isElem(parent)) {
            const pst = getComputedStyle(parent);
            if (pst.display !== "none" && pst.visibility !== "hidden" && pst.visibility !== "collapse" && !skipsOwnContents(pst) && (pst.display === "contents" || isRenderedBox(parent)) && !hasHiddenBoxedAncestor(parent, el)) {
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
    } catch (_) { return !safeHidden(el); }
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
      if (matched.length > 1) return { ok: false, error: "ambiguous", message: "rootCss matched " + matched.length + " elements." };
      root = matched[0];
    }

    const bounds = detectBoundaries(root);
    const selector = "a,button,input,select,textarea,h1,h2,h3,table,tr,article,section,ul,ol,li,[role],[data-product-id],[data-row]";
    const all = safeQSA(root, selector);
    const items = [], descBudget = { steps: 20000, exhausted: false };
    let eligible = 0;
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (!isElementVisible(el, descBudget)) continue;
      eligible += 1;
      if (eligible > limit) break;
      if (items.length >= limit) continue;
      const tag = safeTag(el), rawClass = safeClass(el);
      const cls = rawClass ? rawClass.trim().split(/\s+/).filter(Boolean).slice(0, 6) : [];
      const dataAttrs = {}, attrs = safeAttrs(el);
      let dataCount = 0;
      if (attrs) {
        for (let a = 0; a < attrs.length && dataCount < MAX_DATA_ATTRS; a += 1) {
          const attr = attrs[a];
          if (attr && attr.name && attr.name.toLowerCase().startsWith("data-")) { dataAttrs[attr.name] = String(attr.value || "").slice(0, 80); dataCount += 1; }
        }
      }
      const role = safeGetAttr(el, "role") || "";
      const name = (safeGetAttr(el, "aria-label") || safeGetAttr(el, "name") || safeGetAttr(el, "title") || "").slice(0, 120);
      const rawText = (tag === "input" || tag === "textarea")
        ? (isSensitiveInput(el) ? "[REDACTED]" : String(safeValue(el) || "").slice(0, MAX_TEXT_LEN))
        : safeText(el).trim().slice(0, MAX_TEXT_LEN);
      const disabled = globalThis.__icodeV3Internal.isDisabledEl(el);
      const type = String(safeGetAttr(el, "type") || "").toLowerCase();
      const checked = (tag === "input" && (type === "checkbox" || type === "radio")) ? safeChecked(el) : null;
      items.push({ tag, id: safeId(el), classes: cls, role, name, dataAttrs, text: rawText, disabled, checked });
    }
    return { ok: true, value: { url: String(location.href || ""), title: String(document.title || ""), complete: bounds.scanComplete && !descBudget.exhausted && eligible <= limit, hasFrames: bounds.hasFrames, hasShadowRoots: bounds.hasShadowRoots, items } };
  }

  function queryOne(scopeHandle, css) {
    const scope = resolveScope(scopeHandle);
    if (!scope.ok) return scope;
    let nodes;
    try { nodes = safeQSA(scope.node, String(css || "")); } catch (err) { return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) }; }
    if (nodes.length === 0) return { ok: false, error: "not_found", message: "Selector matched 0 elements." };
    if (nodes.length > 1) return { ok: false, error: "ambiguous", message: "Selector matched " + nodes.length + " elements.", count: nodes.length };
    const reg = registerHandle(nodes[0]);
    return reg.ok ? { ok: true, value: { handle: reg.handle } } : reg;
  }

  function queryAll(scopeHandle, css, opts) {
    const scope = resolveScope(scopeHandle);
    if (!scope.ok) return scope;
    const limit = clampInt(opts && opts.limit, 60, 1, 200), off = parseOffset(opts && opts.offset);
    if (!off.ok) return off;
    let nodes;
    try { nodes = safeQSA(scope.node, String(css || "")); } catch (err) { return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) }; }
    const total = nodes.length, start = Math.min(total, off.value), end = Math.min(total, start + limit);
    if (store.handles.size + (end - start) > MAX_HANDLE_STORE) return { ok: false, error: "handle_limit_exceeded", message: "Handle store capacity exceeded." };
    const handles = [];
    for (let i = start; i < end; i += 1) {
      const reg = registerHandle(nodes[i]);
      if (!reg.ok) return { ok: false, error: reg.error, message: "Handle store capacity exceeded." };
      handles.push(reg.handle);
    }
    return { ok: true, value: { handles, total, complete: end >= total } };
  }

  function splitTopLevelField(raw) {
    let quote = "", esc = false, brackets = 0, parens = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (quote) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === "\"") { quote = ch; continue; }
      if (ch === "[") { brackets += 1; continue; }
      if (ch === "]" && brackets > 0) { brackets -= 1; continue; }
      if (ch === "(") { parens += 1; continue; }
      if (ch === ")" && parens > 0) { parens -= 1; continue; }
      if (brackets === 0 && parens === 0 && ch === ":" && raw[i + 1] === ":") {
        return [raw.slice(0, i).trim(), raw.slice(i + 2).trim()];
      }
    }
    return [raw, "$text"];
  }

  function extractField(rowEl, expr) {
    const raw = String(expr || "").trim();
    if (raw === "$text") return safeText(rowEl);
    if (raw === "$value") return safeValue(rowEl);
    if (raw === "$checked") return safeChecked(rowEl);
    if (raw.startsWith("@")) {
      const name = safeAttrName(raw.slice(1));
      if (!name) return null;
      if (name === "value" && isSensitiveInput(rowEl)) return "[REDACTED]";
      return safeGetAttr(rowEl, name);
    }
    const [css, suffix] = splitTopLevelField(raw);
    let target = null;
    try { target = safeQS(rowEl, css); } catch (err) { throw new Error("Invalid field selector: " + css); }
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
    const off = parseOffset(opts && opts.offset);
    if (!off.ok) return off;
    let nodes;
    try {
      nodes = safeQSA(scope.node, String(css || ""));
    } catch (err) {
      return { ok: false, error: "invalid_input", message: "Invalid CSS selector: " + String(err) };
    }
    const total = nodes.length;
    const start = Math.min(total, off.value);
    const end = Math.min(total, start + limit);
    const rows = [];
    for (let i = start; i < end; i += 1) {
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
    if (readOp === "checked") return { ok: true, value: safeChecked(el) };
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
      safeMatches, safeClosest, safeText, safeChildNodes, safeParentEl, safeConnected,
      safeContains, safeRect, safeContentEditable, safeChecked, safeQS, classifyEditableTarget,
    },
    isDisabledEl,
    isEditableEl: (el) => classifyEditableTarget(el) !== "unsupported",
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
