// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Standalone DOM helper runtime for iCode browser-use v2 (runs exclusively in an isolated world).
(() => {
  if (globalThis.__icodeBrowserV2) return;

  function computedStyleOf(el) {
    const win = el && el.ownerDocument && el.ownerDocument.defaultView;
    return win && typeof win.getComputedStyle === "function" ? win.getComputedStyle(el) : null;
  }

  const UNSLOTTED = Symbol("unslotted");

  function isDisplayContents(el) {
    const style = computedStyleOf(el);
    return Boolean(style && style.display === "contents");
  }

  function isSummaryOfClosedDetails(cur, details) {
    if ((cur.tagName || "").toLowerCase() !== "summary") return false;
    if (!details.children) return true;
    for (const c of details.children) {
      if ((c.tagName || "").toLowerCase() === "summary") return c === cur;
    }
    return true;
  }

  function flatParentOf(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    const p = node.parentElement;
    if (p) {
      if (p.shadowRoot) return UNSLOTTED;
      if ((p.tagName || "").toLowerCase() === "slot" && typeof p.assignedNodes === "function" && p.assignedNodes({ flatten: true }).length > 0) return UNSLOTTED;
      return p;
    }
    return (node.parentNode && node.parentNode.host) || null;
  }

  function flatChildrenOf(el) {
    if ((el.tagName || "").toLowerCase() === "slot" && typeof el.assignedNodes === "function") {
      const assigned = el.assignedNodes({ flatten: true });
      if (assigned.length > 0) return assigned;
    }
    return (el.shadowRoot && el.shadowRoot.childNodes) || el.childNodes || [];
  }

  function hasRenderedRangeRect(node) {
    const doc = node && node.ownerDocument;
    if (!doc || typeof doc.createRange !== "function") return null;
    try {
      const range = doc.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) { if (r.width > 0 || r.height > 0) return true; }
      return false;
    } catch (_e) { return null; }
  }

  function isHiddenInFlatTree(el, checkOpacity) {
    for (let cur = el, hops = 0; cur && hops < 64; hops += 1) {
      const p = flatParentOf(cur);
      if (p === UNSLOTTED) return true;
      if (!p) return false;
      if ((p.tagName || "").toLowerCase() === "details" && !p.open && !isSummaryOfClosedDetails(cur, p)) return true;
      const ps = computedStyleOf(p);
      if (ps && (ps.display === "" || ps.display === "none" || ps.contentVisibility === "hidden" || (checkOpacity && ps.opacity === "0"))) return true;
      if ((!ps || ps.display !== "contents") && typeof p.checkVisibility === "function") {
        try { return !p.checkVisibility(checkOpacity ? { opacityProperty: true } : undefined); } catch (_e) { /* continue walk */ }
      }
      cur = p;
    }
    return false;
  }

  function isHiddenByLayout(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = computedStyleOf(el);
    if (style && (style.display === "" || style.display === "none" || style.contentVisibility === "hidden")) return true;
    if (style && style.display === "contents") return isHiddenInFlatTree(el, false);
    if (typeof el.checkVisibility === "function") {
      try { if (!el.checkVisibility()) return true; } catch (_e) { /* ignore */ }
    }
    return false;
  }

  function isTextNodeHidden(node) {
    const parent = node.parentElement || node.parentNode;
    const pStyle = parent && parent.nodeType === 1 ? computedStyleOf(parent) : null;
    if (pStyle && (pStyle.display === "" || pStyle.display === "none" || pStyle.visibility === "hidden" || pStyle.visibility === "collapse")) return true;
    const fp = flatParentOf(node);
    if (fp === UNSLOTTED) return true;
    if (fp && fp !== parent && isHiddenByLayout(fp)) return true;
    return Boolean(String(node.nodeValue || "").trim()) && hasRenderedRangeRect(node) === false;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = computedStyleOf(el);
    if (!style || style.display === "" || style.display === "none" || style.display === "contents" || style.contentVisibility === "hidden" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
    if (typeof el.checkVisibility === "function") {
      try { if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false; } catch (_e) { /* ignore */ }
    } else if (isHiddenInFlatTree(el, true)) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  function _isVisibleForQuery(el, depth) {
    if (!el || el.nodeType !== 1) return false;
    if (!isDisplayContents(el)) return isVisible(el);
    const style = computedStyleOf(el);
    if (depth >= 16 || !style || style.opacity === "0" || style.contentVisibility === "hidden" || isHiddenInFlatTree(el, true)) return false;
    for (const child of flatChildrenOf(el)) {
      if (child.nodeType === 1 && _isVisibleForQuery(child, depth + 1)) return true;
      if (child.nodeType === 3 && String(child.nodeValue || "").trim() && !isTextNodeHidden(child)) return true;
    }
    return false;
  }

  function isVisibleForQuery(el) { return _isVisibleForQuery(el, 0); }

  function isEffectivelyDisabled(el) {
    if (!el || el.nodeType !== 1) return false;
    if (Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true") return true;
    try { if (typeof el.matches === "function" && el.matches(":disabled")) return true; } catch (_e) { /* ignore */ }
    return false;
  }

  function isSensitiveAutocomplete(raw) {
    return String(raw || "").trim().toLowerCase().split(/\s+/).some(
      (tok) => tok === "one-time-code" || tok.startsWith("cc-") || tok.includes("password"),
    );
  }

  function isSensitiveInput(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "input" && (el.type || "").toLowerCase() === "password") return true;
    return (tag === "input" || tag === "select" || tag === "textarea") && isSensitiveAutocomplete(el.getAttribute("autocomplete"));
  }

  function collectRoots(startRoot) {
    const roots = [];
    const seen = new Set();
    const queue = [startRoot || document];
    let capped = false;
    while (queue.length > 0) {
      if (roots.length >= 256) { capped = true; break; }
      const root = queue.shift();
      if (!root || seen.has(root)) continue;
      seen.add(root);
      roots.push(root);
      let all;
      try { all = root.querySelectorAll("*"); } catch (_e) { continue; }
      for (const el of all) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) queue.push(el.shadowRoot);
        if (el.tagName === "IFRAME") {
          try { if (el.contentDocument && !seen.has(el.contentDocument)) queue.push(el.contentDocument); } catch (_e) { /* cross-origin */ }
        }
      }
    }
    return { roots, capped };
  }

  function* matchesInRoots(selector, roots) {
    // The light trees of distinct Document, ShadowRoot and element roots are disjoint.
    // collectRoots deduplicates roots. Keep only one root's NodeList at a time.
    for (const root of roots) {
      let matches;
      try { matches = root.querySelectorAll(selector); } catch (err) {
        throw new Error("Invalid CSS selector: " + String(err && err.message ? err.message : err));
      }
      yield* matches;
    }
  }

  function findFirst(selector, predicate = isVisible) {
    let first = null;
    for (const node of matchesInRoots(selector, collectRoots(document).roots)) {
      first ||= node;
      if (predicate(node)) return node;
    }
    return first;
  }

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return "another element";
    const tag = (el.tagName || "element").toLowerCase();
    const id = el.id ? "#" + String(el.id).slice(0, 32) : "";
    const cls = !id && typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".").slice(0, 32) : "";
    const role = el.getAttribute("role");
    const rolePart = role ? "[role=" + String(role).slice(0, 24) + "]" : "";
    const label = String(el.getAttribute("aria-label") || el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 32);
    return tag + id + cls + rolePart + (label ? ' "' + label.replace(/"/g, "'") + '"' : "");
  }

  function isSameOrLabelFor(hit, target) {
    if (!hit || !target) return false;
    if (hit === target || target.contains(hit)) return true;
    for (let n = hit, hops = 0; n && hops < 16; hops += 1) {
      if (n === target || target.contains(n)) return true;
      n = n.assignedSlot || n.parentNode || n.host || null;
    }
    if (typeof target.querySelectorAll === "function") {
      for (const slot of target.querySelectorAll("slot")) {
        if (typeof slot.assignedNodes !== "function") continue;
        for (const node of slot.assignedNodes({ flatten: true })) {
          if (node === hit || (node.nodeType === 1 && node.contains(hit))) return true;
        }
      }
    }
    if (hit.tagName === "LABEL" && (hit.control === target || hit.contains(target))) return true;
    if (target.labels) {
      for (const lbl of target.labels) {
        if (lbl === hit || lbl.contains(hit)) return true;
      }
    }
    return false;
  }

  function checkOcclusion(el) {
    let cur = el;
    const rect = cur.getBoundingClientRect();
    let x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    for (let hops = 0; cur && hops < 16; hops += 1) {
      const root = typeof cur.getRootNode === "function" ? cur.getRootNode() : cur.ownerDocument;
      if (root && typeof root.elementsFromPoint === "function") {
        const hits = root.elementsFromPoint(x, y);
        if (hits && hits.length > 0 && !isSameOrLabelFor(hits[0], cur)) return { occluded: true, occludedBy: describeElement(hits[0]) };
      }
      if (root && root.host) { cur = root.host; continue; }
      const win = cur.ownerDocument && cur.ownerDocument.defaultView;
      if (win && win !== window && win.frameElement) {
        const frameRect = win.frameElement.getBoundingClientRect();
        x += frameRect.left; y += frameRect.top; cur = win.frameElement; continue;
      }
      break;
    }
    return { occluded: false, occludedBy: "" };
  }

  function viewportPoint(el) {
    const rect = el.getBoundingClientRect();
    let win = el.ownerDocument.defaultView;
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    while (win && win !== window && win.frameElement) {
      const frameRect = win.frameElement.getBoundingClientRect();
      x += frameRect.left;
      y += frameRect.top;
      win = win.parent;
    }
    return { x, y, width: rect.width, height: rect.height };
  }

  function scrollCentered(el) {
    try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (_e) { el.scrollIntoView(); }
  }

  function fail(error, message) { return { ok: false, error, message }; }

  function inspectElement(el) {
    if (!el || !el.isConnected) return { found: false };
    scrollCentered(el);
    const pt = viewportPoint(el);
    const visible = isVisible(el);
    const disabled = isEffectivelyDisabled(el);
    const tag = (el.tagName || "").toLowerCase();
    const editable = !disabled && !el.readOnly && (tag === "textarea" || tag === "select" || el.isContentEditable || (tag === "input" && !["hidden", "button", "submit", "reset", "checkbox", "radio"].includes((el.type || "").toLowerCase())));
    const occ = visible ? checkOcclusion(el) : { occluded: false, occludedBy: "" };
    return {
      found: true, visible, disabled, editable, occluded: occ.occluded, occludedBy: occ.occludedBy, tag,
      x: pt.x, y: pt.y, docX: pt.x + (window.scrollX || 0), docY: pt.y + (window.scrollY || 0), width: pt.width, height: pt.height,
    };
  }

  const boundTargets = new Map();
  let nextTargetToken = 1;

  function inspectSelector(selector) { const el = findFirst(selector); return el ? inspectElement(el) : { found: false }; }

  function bindSelector(selector) {
    const el = findFirst(selector);
    if (!el) return { found: false };
    const info = inspectElement(el);
    if (!info.found) return info;
    const token = "t" + String(nextTargetToken++);
    boundTargets.set(token, el);
    info.token = token;
    return info;
  }

  function reinspectBound(token) {
    const el = boundTargets.get(String(token || ""));
    return el && el.isConnected ? inspectElement(el) : { found: false };
  }

  function releaseBound(token) { boundTargets.delete(String(token || "")); return true; }

  function setFormValue(el, tag, val) {
    const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.set === "function") desc.set.call(el, val); else el.value = val;
  }

  function valuesMatchInput(inputType, expected, actual) {
    if (inputType === "range" || inputType === "number") {
      const trimmed = expected.trim();
      if (trimmed === "") return actual === "";
      const expNum = Number(trimmed), actNum = Number(actual);
      return actual !== "" && Number.isFinite(expNum) && Number.isFinite(actNum) && expNum === actNum;
    }
    if (inputType === "color") return actual.toLowerCase() === expected.trim().toLowerCase();
    return actual === expected.replace(/\r\n/g, "\n");
  }

  function fillElement(el, value, clear) {
    if (!el || !el.isConnected) return fail("not_found", "Element is no longer connected.");
    if (isEffectivelyDisabled(el)) return fail("bad_request", "Target element is disabled.");
    if (Boolean(el.readOnly) || el.getAttribute("aria-readonly") === "true") return fail("bad_request", "Target element is read-only.");
    scrollCentered(el);
    if (!isVisible(el)) return fail("not_visible", "Target element is not visible.");
    const tag = (el.tagName || "").toLowerCase();
    if (el.isContentEditable) {
      el.focus();
      el.textContent = clear ? String(value) : String(el.textContent || "") + String(value);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(value) }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (tag === "input" || tag === "textarea") {
      const inputType = tag === "input" ? (el.type || "text").toLowerCase() : "textarea";
      if (["hidden", "button", "submit", "reset", "checkbox", "radio", "file", "image"].includes(inputType)) {
        return fail("bad_request", "Target <input type=" + inputType + "> does not support fill.");
      }
      el.focus();
      const prev = String(el.value || ""), next = clear ? String(value) : prev + String(value);
      setFormValue(el, tag, next);
      const actual = String(el.value || "");
      if (!valuesMatchInput(inputType, next, actual)) {
        setFormValue(el, tag, prev);
        return fail("bad_request", "Control rejected or clamped value " + JSON.stringify(next) + " (got " + JSON.stringify(actual) + ").");
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    return fail("bad_request", "Target element <" + tag + "> does not support fill.");
  }

  function fillSelector(selector, value, clear) {
    const el = findFirst(selector);
    return el ? fillElement(el, value, clear) : fail("not_found", "No element matches selector: " + selector);
  }

  function selectElement(el, value) {
    if (!el || !el.isConnected) return fail("not_found", "Element is no longer connected.");
    if ((el.tagName || "").toLowerCase() !== "select") return fail("bad_request", "Target element is not a <select>.");
    if (isEffectivelyDisabled(el)) return fail("bad_request", "Target <select> is disabled.");
    scrollCentered(el);
    if (!isVisible(el)) return fail("not_visible", "Target <select> is not visible.");
    const want = String(value);
    const options = Array.from(el.options || []);
    const match =
      options.find((o) => o.value === want) ||
      options.find((o) => (o.textContent || "").trim() === want) ||
      options.find((o) => (o.textContent || "").trim().toLowerCase() === want.toLowerCase());
    if (!match) return fail("not_found", "No <option> matches " + JSON.stringify(want));
    if (Boolean(match.disabled) || Boolean(match.parentElement && (match.parentElement.tagName || "").toLowerCase() === "optgroup" && match.parentElement.disabled)) {
      return fail("bad_request", "Matched <option> is disabled.");
    }
    const prev = el.value;
    el.focus();
    el.value = match.value;
    if (el.value !== match.value) {
      el.value = prev;
      return fail("bad_request", "Target <select> rejected value " + JSON.stringify(match.value));
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  }

  function selectSelector(selector, value) {
    const el = findFirst(selector);
    return el ? selectElement(el, value) : fail("not_found", "No element matches selector: " + selector);
  }

  function scrollElement(el) {
    if (!el || !el.isConnected) return fail("not_found", "Element is no longer connected.");
    scrollCentered(el);
    return { ok: true };
  }

  function scrollTarget(selector, direction) {
    if (selector) { const el = findFirst(selector); return el ? scrollElement(el) : fail("not_found", "No element matches selector: " + selector); }
    const dx = direction === "left" ? -Math.round(window.innerWidth * 0.75) : direction === "right" ? Math.round(window.innerWidth * 0.75) : 0;
    const dy = direction === "up" ? -Math.round(window.innerHeight * 0.75) : direction === "down" ? Math.round(window.innerHeight * 0.75) : 0;
    window.scrollBy(dx, dy);
    return { ok: true };
  }

  function readTextOn(target, offset, maxChars) {
    if (!target || !target.isConnected) return fail("not_found", "Element is no longer connected.");
    const clean = readSafeText(target, false, true).replace(/\r\n/g, "\n").trim();
    const chars = Array.from(clean);
    const start = Math.max(0, Number(offset) || 0);
    const limit = Math.max(1, Number(maxChars) || 3500);
    return { ok: true, text: chars.slice(start, start + limit).join(""), totalChars: chars.length };
  }

  function readText(selector, offset, maxChars) {
    const target = selector ? findFirst(selector, isVisibleForQuery) : (document.body || document.documentElement);
    return target ? readTextOn(target, offset, maxChars) : fail("not_found", "No element matches selector: " + selector);
  }

  // One observer per isolated document. Attribute churn from animations cannot starve a wait.
  let lastEdit;
  function quietDocument() {
    if (document.readyState === "loading") return false;
    if (lastEdit === undefined) {
      lastEdit = performance.now();
      new MutationObserver(() => { lastEdit = performance.now(); })
        .observe(document, { subtree: true, childList: true, characterData: true });
    }
    return performance.now() - lastEdit >= 80;
  }

  function checkWaitOn(el, until, value) {
    if (until === "gone") return !el || !el.isConnected || !isVisibleForQuery(el);
    if (!el || !el.isConnected) return false;
    if (until === "visible") return isVisibleForQuery(el);
    if (until === "editable") return isVisible(el) && Boolean(inspectElement(el).editable);
    if (until === "text") return String((el.innerText || el.textContent) || "").includes(String(value || ""));
    if (until === "stable") return quietDocument();
    return false;
  }

  function checkWait(until, selector, value) {
    if (until === "url") return window.location.href.includes(String(value || ""));
    if (until === "stable") return quietDocument();
    if (selector) return checkWaitOn(findFirst(selector, until === "editable" ? isVisible : isVisibleForQuery), until, value);
    if (until === "text") return checkWaitOn(document.body, "text", value);
    if (until === "gone") return !checkWaitOn(document.body, "text", value);
    return false;
  }

  function isInsideSensitiveControl(el) {
    for (let cur = el, hops = 0; cur && hops < 32; hops += 1) {
      if (cur.nodeType === 1 && isSensitiveInput(cur)) return true;
      cur = cur.parentElement || (cur.nodeType === 1 ? cur.parentNode : null);
    }
    return false;
  }

  const SENSITIVE_SELECTOR = "input[type='password'], input[autocomplete], select[autocomplete], textarea[autocomplete]";

  function hasSensitiveDescendant(node) {
    if (!node || node.nodeType !== 1 || typeof node.querySelectorAll !== "function") return false;
    for (const c of node.querySelectorAll(SENSITIVE_SELECTOR)) {
      if (isSensitiveInput(c)) return true;
    }
    return false;
  }

  function redactSensitive(node) {
    const lbl = typeof node.getAttribute === "function" ? node.getAttribute("label") : "";
    return ("value" in node && node.value) || node.textContent || lbl ? "[REDACTED]" : "";
  }

  function visibleText(node) {
    if (isHiddenByLayout(node)) return "";
    if ((node.tagName || "").toLowerCase() === "textarea") return String(node.value || "");
    return "innerText" in node ? String(node.innerText || "") : String(node.textContent || "");
  }

  const BLOCK_TAGS = new Set(
    "address article aside blockquote dd div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tr ul".split(" "),
  );

  function collectSafeText(node, exact, multiline) {
    if (!node) return "";
    if (node.nodeType === 3) {
      if (exact) return String(node.nodeValue || "");
      return isTextNodeHidden(node) ? "" : String(node.nodeValue || "");
    }
    if (node.nodeType !== 1) return "";
    const tag = (node.tagName || "").toLowerCase();
    if (!exact && tag === "br") return "\n";
    if (!exact && (tag === "script" || tag === "style" || tag === "noscript" || tag === "template")) return "";
    if (!exact && isHiddenByLayout(node)) return "";
    if (!exact && tag === "details" && !node.open) {
      const sum = Array.from(node.children || []).find((c) => (c.tagName || "").toLowerCase() === "summary");
      return sum ? collectSafeText(sum, exact, multiline) : "";
    }
    if (isInsideSensitiveControl(node)) return redactSensitive(node);
    if (!exact && !hasSensitiveDescendant(node) && !isDisplayContents(node)) return visibleText(node);
    let out = "";
    for (const child of node.childNodes || []) {
      const piece = collectSafeText(child, exact, multiline);
      if (!piece) continue;
      if (exact) {
        out += piece;
      } else {
        const isBlock = Boolean(multiline && child.nodeType === 1 && BLOCK_TAGS.has((child.tagName || "").toLowerCase()));
        const sep = !out ? "" : isBlock ? (out.endsWith("\n") ? "" : "\n") : !/\s$/.test(out) && !/^\s/.test(piece) ? " " : "";
        out += sep + piece + (isBlock && !piece.endsWith("\n") ? "\n" : "");
      }
    }
    return out;
  }

  function readSafeText(node, exact, multiline) {
    if (isInsideSensitiveControl(node)) return redactSensitive(node);
    if (!hasSensitiveDescendant(node) && (exact || !isDisplayContents(node))) {
      if (exact) return String(node.textContent || "");
      const raw = visibleText(node);
      return multiline ? raw.replace(/\r\n/g, "\n").trim() : raw.replace(/\s+/g, " ").trim();
    }
    const text = collectSafeText(node, exact, multiline);
    if (exact) return text;
    if (multiline) return text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return text.replace(/\s+/g, " ").trim();
  }

  function extractField(itemEl, spec) {
    const targets = spec.selector ? matchesInRoots(spec.selector, collectRoots(itemEl).roots) : [itemEl];
    const readOne = (node) => {
      if (spec.mode === "exact") return readSafeText(node, true);
      if (spec.mode === "attr") {
        const attr = spec.attr;
        if (attr === "value") {
          const val = "value" in node ? String(node.value || "") : String(node.getAttribute("value") || "");
          return isInsideSensitiveControl(node) ? (val ? "[REDACTED]" : "") : val;
        }
        if (attr === "checked" && "checked" in node) return Boolean(node.checked);
        if (attr === "disabled") return isEffectivelyDisabled(node);
        const raw = node.getAttribute(attr);
        if (attr === "label" && isInsideSensitiveControl(node)) return raw ? "[REDACTED]" : "";
        return raw === null ? "" : raw;
      }
      return readSafeText(node, false);
    };
    if (spec.multi) return Array.from(targets, readOne);
    for (const node of targets) return readOne(node);
    return "";
  }

  function queryDomOn(rootEl, selector, fields, visibleOnly, offset, limit) {
    if (!rootEl || (rootEl !== document && !rootEl.isConnected)) {
      return { ok: false, error: "not_found", message: "Root element is no longer connected." };
    }
    const { roots, capped } = collectRoots(rootEl);
    let total = 0;
    const slice = [];
    for (const node of matchesInRoots(selector, roots)) {
      if (visibleOnly && !isVisibleForQuery(node)) continue;
      if (total >= offset && slice.length < limit) slice.push(node);
      total++;
    }
    const scanCapped = total > 2000 || capped;
    const items = slice.map((el, idx) => {
      const row = { index: offset + idx };
      if (!fields || fields.length === 0) { row.text = readSafeText(el, false); return row; }
      for (const spec of fields) row[spec.key] = extractField(el, spec);
      return row;
    });
    return { ok: true, url: window.location.href, totalMatched: total, items, scanCapped };
  }

  function queryDom(selector, fields, rootSelector, visibleOnly, offset, limit) {
    const rootEl = rootSelector ? findFirst(rootSelector, isVisibleForQuery) : document;
    return rootEl ? queryDomOn(rootEl, selector, fields, visibleOnly, offset, limit) : { ok: false, error: "not_found", message: "No root matches selector: " + rootSelector };
  }

  function navReadiness() {
    const domReady = document.readyState === "interactive" || document.readyState === "complete";
    if (!domReady) return { ready: false, resources: 0, url: window.location.href, title: document.title };
    const interactive = document.querySelector("a,button,input,select,textarea,[role='button'],[role='link'],canvas");
    const hasText = !interactive && Boolean(document.body?.innerText.trim()) && !document.querySelector('[aria-busy="true"],[role="progressbar"]');
    let resources = 0;
    try { resources = performance.getEntriesByType("resource").length; } catch (_e) { resources = 0; }
    return { ready: Boolean(interactive || hasText), interactive: Boolean(interactive), quiet: quietDocument(), resources };
  }

  function pageMeta() { return { url: window.location.href, title: document.title }; }

  globalThis.__icodeBrowserV2 = {
    inspectElement, inspectSelector, bindSelector, reinspectBound, releaseBound,
    fillElement, fillSelector, selectElement, selectSelector, scrollElement, scrollTarget,
    readTextOn, readText, checkWaitOn, checkWait, queryDomOn, queryDom, navReadiness, pageMeta,
    _test: {
      isSameOrLabelFor, isSensitiveAutocomplete, isSensitiveInput, isVisible, isVisibleForQuery,
      isInsideSensitiveControl, isHiddenByLayout, isTextNodeHidden, readSafeText, valuesMatchInput, extractField,
    },
  };
})();
