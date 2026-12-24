// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Write-preparation, single-gesture native activation fingerprint, and mutation helpers
// executed strictly inside the CDP Isolated World under a single combined SHA-256 digest.

(() => {
  "use strict";

  const internal = globalThis.__icodeV3Internal;
  const { resetIfNeeded, resolveScope, isSensitiveInput, isOptionEffectivelyDisabled } = internal;

  const INTERACTIVE_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab",
    "textbox", "combobox", "listbox", "slider", "spinbutton",
  ]);
  const INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea", "summary", "details"]);
  const FORM_CONTROL_TAGS = new Set(["button", "input", "select", "textarea"]);

  // Ephemeral single-gesture state (never persisted across tool calls or click()/press() invocations).
  let activeGesture = null, activeKeyGesture = null, activeFillGesture = null;

  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const XLINK_NS = "http://www.w3.org/1999/xlink";
  const PLAIN_TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password"]);
  const EDIT_NAV_KEYS = new Set([
    "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
  ]);
  const NATIVE_ACTIVATOR_TAGS = new Set(["button", "input", "select", "textarea", "summary", "label"]);

  const pg = (proto, prop) => { const d = proto ? Object.getOwnPropertyDescriptor(proto, prop) : null; return d && typeof d.get === "function" ? d.get : null; };
  const pm = (proto, prop) => (proto && typeof proto[prop] === "function" ? proto[prop] : null);
  const elGetAttr = pm(Element.prototype, "getAttribute"), elHasAttr = pm(Element.prototype, "hasAttribute");
  const elGetAttrNS = pm(Element.prototype, "getAttributeNS"), elClosest = pm(Element.prototype, "closest");
  const elMatches = pm(Element.prototype, "matches"), elTagNameGet = pg(Element.prototype, "tagName"), elNsGet = pg(Element.prototype, "namespaceURI");
  const formActionGet = pg(HTMLFormElement.prototype, "action"), formMethodGet = pg(HTMLFormElement.prototype, "method");
  const formEnctypeGet = pg(HTMLFormElement.prototype, "enctype"), formNoValidateGet = pg(HTMLFormElement.prototype, "noValidate");
  const btnTypeGet = pg(HTMLButtonElement.prototype, "type"), btnNameGet = pg(HTMLButtonElement.prototype, "name"), btnValueGet = pg(HTMLButtonElement.prototype, "value");
  const btnFormGet = pg(HTMLButtonElement.prototype, "form"), btnDisabledGet = pg(HTMLButtonElement.prototype, "disabled");
  const btnFormActionGet = pg(HTMLButtonElement.prototype, "formAction"), btnFormMethodGet = pg(HTMLButtonElement.prototype, "formMethod"), btnFormEnctypeGet = pg(HTMLButtonElement.prototype, "formEnctype");
  const inpTypeGet = pg(HTMLInputElement.prototype, "type"), inpNameGet = pg(HTMLInputElement.prototype, "name"), inpValueGet = pg(HTMLInputElement.prototype, "value");
  const inpFormGet = pg(HTMLInputElement.prototype, "form"), inpReadOnlyGet = pg(HTMLInputElement.prototype, "readOnly"), inpDisabledGet = pg(HTMLInputElement.prototype, "disabled");
  const inpFormActionGet = pg(HTMLInputElement.prototype, "formAction"), inpFormMethodGet = pg(HTMLInputElement.prototype, "formMethod"), inpFormEnctypeGet = pg(HTMLInputElement.prototype, "formEnctype");
  const selNameGet = pg(HTMLSelectElement.prototype, "name"), selFormGet = pg(HTMLSelectElement.prototype, "form"), selDisabledGet = pg(HTMLSelectElement.prototype, "disabled");
  const taNameGet = pg(HTMLTextAreaElement.prototype, "name"), taFormGet = pg(HTMLTextAreaElement.prototype, "form"), taValueGet = pg(HTMLTextAreaElement.prototype, "value"), taReadOnlyGet = pg(HTMLTextAreaElement.prototype, "readOnly"), taDisabledGet = pg(HTMLTextAreaElement.prototype, "disabled");
  const lblControlGet = pg(HTMLLabelElement.prototype, "control"), aHrefGet = pg(HTMLAnchorElement.prototype, "href"), areaHrefGet = pg(HTMLAreaElement.prototype, "href");
  const iframeCwGet = pg(HTMLIFrameElement.prototype, "contentWindow"), frameCwGet = pg(HTMLFrameElement.prototype, "contentWindow");
  const RESERVED_TARGETS = new Set(["", "_self", "_top", "_parent", "_blank"]);
  const readEditableValue = (el) => { const t = safeTag(el); return t === "input" && inpValueGet ? String(inpValueGet.call(el) || "") : t === "textarea" && taValueGet ? String(taValueGet.call(el) || "") : String(el && el.textContent || ""); };
  const isNamedTarget = (raw) => { const s = String(raw || ""); return s !== "" && !RESERVED_TARGETS.has(s.toLowerCase()); };

  const safeTag = (el) => (el && el.nodeType === 1 ? String(elTagNameGet ? elTagNameGet.call(el) : el.tagName || "").toLowerCase() : "");
  const safeNs = (el) => (el && el.nodeType === 1 ? String(elNsGet ? elNsGet.call(el) : el.namespaceURI || "") : "");
  const safeHasAttr = (el, name) => Boolean(el && el.nodeType === 1 && elHasAttr && elHasAttr.call(el, name));
  const safeGetAttr = (el, name) => (el && el.nodeType === 1 && elGetAttr ? elGetAttr.call(el, name) : null);
  const safeMatches = (el, sel) => Boolean(el && el.nodeType === 1 && elMatches && elMatches.call(el, sel));
  const isHtmlLink = (el) => safeNs(el) === HTML_NS && (safeTag(el) === "a" || safeTag(el) === "area") && safeHasAttr(el, "href");
  const isHtmlOption = (el) => Boolean(el && el.nodeType === 1 && safeNs(el) === HTML_NS && (safeTag(el) === "option" || safeTag(el) === "optgroup"));
  const isSvgAnchor = (el) => el && el.nodeType === 1 && safeNs(el) === SVG_NS && safeTag(el) === "a" && (safeHasAttr(el, "href") || Boolean(elGetAttrNS && elGetAttrNS.call(el, XLINK_NS, "href") !== null));
  const controlGetter = (tag, b, i, s, t) => (tag === "button" ? b : tag === "input" ? i : tag === "select" ? s : tag === "textarea" ? t : null);

  function isDisabledEl(el) {
    if (!el || el.nodeType !== 1) return true;
    const t = safeTag(el);
    const ns = safeNs(el);
    if (ns === HTML_NS) {
      const dg = controlGetter(t, btnDisabledGet, inpDisabledGet, selDisabledGet, taDisabledGet);
      if (dg && dg.call(el) === true) return true;
    }
    if (String(safeGetAttr(el, "aria-disabled") || "").toLowerCase() === "true") return true;
    return safeMatches(el, ":disabled");
  }

  function isEditableEl(el) {
    if (!el || el.nodeType !== 1 || isDisabledEl(el)) return false;
    const tag = safeTag(el);
    if (safeNs(el) === HTML_NS && (tag === "input" || tag === "textarea")) {
      const ro = tag === "input" ? inpReadOnlyGet : taReadOnlyGet;
      if (ro && ro.call(el)) return false;
      const t = tag === "input" ? String(inpTypeGet ? inpTypeGet.call(el) : "text").toLowerCase() : "";
      return tag === "textarea" || !["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden"].includes(t);
    }
    return Boolean(el.isContentEditable);
  }

  function targetClassOf(el) {
    if (!el || el.nodeType !== 1 || isDisabledEl(el) || safeNs(el) !== HTML_NS) return "other";
    const tag = safeTag(el);
    if (tag === "textarea") return taReadOnlyGet && taReadOnlyGet.call(el) ? "other" : "textarea";
    if (tag === "input") {
      if (inpReadOnlyGet && inpReadOnlyGet.call(el)) return "other";
      const t = String(inpTypeGet ? inpTypeGet.call(el) : "").toLowerCase();
      return PLAIN_TEXT_INPUT_TYPES.has(t) ? "plain_text_input" : "other";
    }
    return "other";
  }

  const SUBMIT_VALUE_INPUT_TYPES = new Set(["submit", "image", "reset", "button", "checkbox", "radio"]);

  function checkPressAllowlist(el, key) {
    if (key === "Tab" || key === "Shift+Tab" || key === "Escape") return { ok: true };
    if (key === "Enter") {
      return { ok: false, error: "unsupported_capability", message: "Enter key is disabled in v0.3 press(); use fill() for multiline text or explicit click() on the target button." };
    }
    if (key.length === 1 && (key.charCodeAt(0) < 0x20 || key.charCodeAt(0) === 0x7f)) {
      return { ok: false, error: "invalid_input", message: "Control character is not supported in press()." };
    }
    const cls = targetClassOf(el);
    if (key === " ") {
      if (cls === "textarea" || cls === "plain_text_input") return { ok: true };
      return { ok: false, error: "unsupported_capability", message: "Space key is restricted to plain text inputs and <textarea> in v0.3; use explicit click() instead." };
    }
    if (EDIT_NAV_KEYS.has(key) || (key.length === 1 && key !== " ")) {
      if (cls === "textarea" || cls === "plain_text_input") return { ok: true };
      return { ok: false, error: "unsupported_capability", message: "Editing key is restricted to plain text inputs and <textarea> in v0.3." };
    }
    return { ok: false, error: "invalid_input", message: "Unsupported press key: " + key };
  }

  function isInteractiveEl(el, target) {
    if (!el || el.nodeType !== 1) return false;
    const tag = safeTag(el);
    const ns = safeNs(el);
    if (ns === HTML_NS && INTERACTIVE_TAGS.has(tag)) return true;
    if (ns === HTML_NS && tag === "label" && el !== target && (lblControlGet ? lblControlGet.call(el) : el.control) !== target) return true;
    if (isHtmlLink(el) || isSvgAnchor(el)) return true;
    const role = String(safeGetAttr(el, "role") || "").trim().toLowerCase();
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    const tabIdx = safeGetAttr(el, "tabindex");
    if (tabIdx !== null && Number.isFinite(Number(tabIdx)) && Number(tabIdx) >= 0) return true;
    return false;
  }

  function hitsTarget(hit, target) {
    if (!hit || !target) return false;
    if (hit === target) return true;
    const labelCtrl =
      safeNs(target) === HTML_NS && safeTag(target) === "label"
        ? (lblControlGet ? lblControlGet.call(target) : target.control)
        : null;
    if (target.contains(hit)) {
      let cur = hit;
      while (cur && cur !== target) {
        if (cur !== labelCtrl && isInteractiveEl(cur, target)) return false;
        cur = cur.parentElement;
      }
      return cur === target;
    }
    if (labelCtrl && (hit === labelCtrl || labelCtrl.contains(hit))) {
      let cur = hit;
      while (cur && cur !== labelCtrl) {
        if (isInteractiveEl(cur, labelCtrl)) return false;
        cur = cur.parentElement;
      }
      return cur === labelCtrl;
    }
    if (target.labels) {
      for (let i = 0; i < target.labels.length; i += 1) {
        const lbl = target.labels[i];
        if (hit === lbl) return true;
        if (lbl.contains(hit)) {
          let cur = hit;
          while (cur && cur !== lbl) {
            if (isInteractiveEl(cur, target)) return false;
            cur = cur.parentElement;
          }
          return cur === lbl;
        }
      }
    }
    return false;
  }

  function getBaseTarget() {
    const base = document.querySelector && document.querySelector("base[target]");
    return base ? String(safeGetAttr(base, "target") || "") : "";
  }

  function findNearestNativeActivator(startEl) {
    let cur = startEl;
    while (cur && cur.nodeType === 1) {
      if (isSvgAnchor(cur) || isHtmlLink(cur)) return cur;
      if (safeNs(cur) === HTML_NS && NATIVE_ACTIVATOR_TAGS.has(safeTag(cur))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function resolveActivator(el, hitEl) {
    if (!el || el.nodeType !== 1 || !el.isConnected) {
      return { ok: false, error: "unavailable", reason: "disconnected" };
    }
    if (isHtmlOption(el) || (elClosest && isHtmlOption(elClosest.call(el, "option, optgroup")))) {
      return { ok: false, error: "unsupported_capability", reason: "option_click_unsupported_use_selectValue" };
    }
    const start = hitEl && hitEl.nodeType === 1 && el.contains(hitEl) ? hitEl : el;
    let activator = findNearestNativeActivator(start) || el;
    if (isSvgAnchor(activator)) {
      return { ok: false, error: "unsupported_capability", reason: "svg_link_unsupported" };
    }
    if (safeNs(activator) === HTML_NS && safeTag(activator) === "label") {
      const ctrl = lblControlGet ? lblControlGet.call(activator) : activator.control;
      if (safeHasAttr(activator, "for") && !ctrl) {
        return { ok: false, error: "unavailable", reason: "unresolved_label" };
      }
      if (ctrl) activator = ctrl;
    }
    if (isSvgAnchor(activator)) {
      return { ok: false, error: "unsupported_capability", reason: "svg_link_unsupported" };
    }
    if (!activator.isConnected || isDisabledEl(activator)) {
      return { ok: false, error: "unavailable", reason: "activator_disabled_or_detached" };
    }
    return { ok: true, activator };
  }

  function classifyNativeAction(activator, opKind) {
    const tag = safeTag(activator);
    const ns = safeNs(activator);
    const isFormCtrl = ns === HTML_NS && FORM_CONTROL_TAGS.has(tag);
    let actType = "", actName = "", actValue = "", formRef = null;
    if (isFormCtrl) {
      const fg = controlGetter(tag, btnFormGet, inpFormGet, selFormGet, taFormGet);
      const tg = controlGetter(tag, btnTypeGet, inpTypeGet, null, null);
      const ng = controlGetter(tag, btnNameGet, inpNameGet, selNameGet, taNameGet);
      const vg = controlGetter(tag, btnValueGet, inpValueGet, null, null);
      formRef = fg ? fg.call(activator) : null;
      actType = tg ? String(tg.call(activator) || "").toLowerCase() : "";
      actName = ng ? String(ng.call(activator) || "") : "";
      const bindVal = tag === "button" || (tag === "input" && SUBMIT_VALUE_INPUT_TYPES.has(actType));
      actValue = bindVal && vg ? String(vg.call(activator) || "") : "";
    }
    // Edit/press operations bind form ownership and control name, never form/link navigation destinations.
    if (opKind === "fill") {
      return { ok: true, fp: { activator, actionKind: "edit_fill", actTag: tag, actType, actName, actValue: "", formRef, formAction: "", formMethod: "", formTarget: "", formEnctype: "", formNoValidate: false, linkRef: null, linkHref: "", linkTarget: "", namedTargets: [] } };
    }
    if (opKind === "press") {
      return { ok: true, fp: { activator, actionKind: "key_edit", actTag: tag, actType, actName, actValue: "", formRef, formAction: "", formMethod: "", formTarget: "", formEnctype: "", formNoValidate: false, linkRef: null, linkHref: "", linkTarget: "", namedTargets: [] } };
    }
    const isNativeSubmitter = isFormCtrl && ((tag === "button" && actType === "submit") || (tag === "input" && (actType === "submit" || actType === "image")));
    const hasFormSubmit = isNativeSubmitter && formRef !== null;
    const closestLink = elClosest ? elClosest.call(activator, "a[href], area[href]") : null;
    if (closestLink && isSvgAnchor(closestLink)) return { ok: false, error: "unsupported_capability", reason: "svg_link_unsupported" };
    const hasHtmlLink = Boolean(closestLink && isHtmlLink(closestLink));
    let actionKind = "other_control";
    if (hasFormSubmit && hasHtmlLink) actionKind = "submit_and_link";
    else if (hasFormSubmit) actionKind = "native_submit";
    else if (hasHtmlLink) actionKind = "html_link";
    else if (isFormCtrl && (tag === "button" || tag === "input") && actType === "reset") actionKind = "form_reset";
    else if (isFormCtrl && tag === "input" && (actType === "checkbox" || actType === "radio")) actionKind = "toggle_control";
    else if (isFormCtrl && (tag === "button" || tag === "input") && actType === "button") actionKind = "local_button";
    else if (isNativeSubmitter && formRef === null) actionKind = "native_submit_detached_form";

    const namedTargets = [];
    const baseTarget = (hasFormSubmit || hasHtmlLink) ? getBaseTarget() : "";
    let formAction = "", formMethod = "", formTarget = "", formEnctype = "", formNoValidate = false;
    if (hasFormSubmit) {
      const hasFA = safeHasAttr(activator, "formaction"), hasFM = safeHasAttr(activator, "formmethod");
      const hasFT = safeHasAttr(activator, "formtarget"), hasFE = safeHasAttr(activator, "formenctype");
      const fag = controlGetter(tag, btnFormActionGet, inpFormActionGet, null, null);
      const fmg = controlGetter(tag, btnFormMethodGet, inpFormMethodGet, null, null);
      const feg = controlGetter(tag, btnFormEnctypeGet, inpFormEnctypeGet, null, null);
      formAction = hasFA && fag ? String(fag.call(activator) || "") : (formActionGet ? String(formActionGet.call(formRef) || "") : "");
      formMethod = hasFM && fmg ? String(fmg.call(activator) || "").toLowerCase() : (formMethodGet ? String(formMethodGet.call(formRef) || "get").toLowerCase() : "");
      formEnctype = hasFE && feg ? String(feg.call(activator) || "").toLowerCase() : (formEnctypeGet ? String(formEnctypeGet.call(formRef) || "").toLowerCase() : "");
      const chosenTarget = hasFT ? String(safeGetAttr(activator, "formtarget") || "") : (safeHasAttr(formRef, "target") ? String(safeGetAttr(formRef, "target") || "") : "");
      formTarget = chosenTarget || baseTarget;
      formNoValidate = safeHasAttr(activator, "formnovalidate") || Boolean(formNoValidateGet && formNoValidateGet.call(formRef));
      if (isNamedTarget(formTarget) && !namedTargets.includes(formTarget)) namedTargets.push(formTarget);
    }
    let linkRef = null, linkHref = "", linkTarget = "";
    if (hasHtmlLink) {
      linkRef = closestLink;
      const hg = safeTag(closestLink) === "area" ? areaHrefGet : aHrefGet;
      linkHref = hg ? String(hg.call(closestLink) || "") : String(safeGetAttr(closestLink, "href") || "");
      const rawLinkTarget = safeHasAttr(closestLink, "target") ? String(safeGetAttr(closestLink, "target") || "") : "";
      linkTarget = rawLinkTarget || baseTarget;
      if (isNamedTarget(linkTarget) && !namedTargets.includes(linkTarget)) namedTargets.push(linkTarget);
    }
    return { ok: true, fp: { activator, actionKind, actTag: tag, actType, actName, actValue, formRef, formAction, formMethod, formTarget, formEnctype, formNoValidate, linkRef, linkHref, linkTarget, namedTargets } };
  }

  function resolveNativeActivation(el, hitEl, opKind) {
    const resolved = resolveActivator(el, hitEl);
    if (!resolved.ok) return resolved;
    return classifyNativeAction(resolved.activator, opKind || "click");
  }

  function compareActionFingerprints(a, b) {
    if (!a || !b) return false;
    for (const k of ["activator","actionKind","actTag","actType","actName","actValue","formRef","formAction","formMethod","formTarget","formEnctype","formNoValidate","linkRef","linkHref","linkTarget"]) {
      if (a[k] !== b[k]) return false;
    }
    const at = a.namedTargets || [], bt = b.namedTargets || [];
    if (at.length !== bt.length) return false;
    for (let i = 0; i < at.length; i += 1) { if (at[i] !== bt[i]) return false; }
    return true;
  }

  const fingerprintsEqual = compareActionFingerprints;

  function prepareClick(payload) {
    activeGesture = null;
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    const el = scope.node;
    if (isDisabledEl(el)) {
      return { ok: false, mutated: false, error: "invalid_input", message: "Target element is disabled." };
    }
    const before = resolveNativeActivation(el, null);
    if (!before.ok) {
      return { ok: false, mutated: false, error: before.error || "unavailable", message: "Unresolved native activation: " + before.reason };
    }
    try {
      el.scrollIntoView({ block: "center", inline: "center" });
    } catch (_) {}
    if (!el.isConnected || isDisabledEl(el)) {
      return { ok: false, mutated: false, error: "unavailable", message: "Target element changed during scroll." };
    }
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, mutated: false, error: "unavailable", message: "Target element has zero layout size." };
    }
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      return { ok: false, mutated: false, error: "unavailable", message: "Target element center is outside the viewport." };
    }
    const hit = document.elementFromPoint(x, y);
    if (!hitsTarget(hit, el)) {
      return {
        ok: false,
        mutated: false,
        error: "unavailable",
        message: "Target element is obscured or shadowed by another control at its click center.",
      };
    }
    const afterScroll = resolveNativeActivation(el, hit);
    if (!afterScroll.ok || !fingerprintsEqual(before.fp, afterScroll.fp)) {
      return {
        ok: false,
        mutated: false,
        error: (!afterScroll.ok && afterScroll.error) || "unavailable",
        message: "Target native activation changed during scroll.",
      };
    }
    activeGesture = { handle: payload.handle, el, fp: afterScroll.fp, x, y };
    return { ok: true, value: { x, y, actionKind: afterScroll.fp.actionKind, namedTargets: afterScroll.fp.namedTargets } };
  }

  function verifyClick(payload) {
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) {
      activeGesture = null;
      return scope;
    }
    if (!activeGesture || activeGesture.handle !== payload.handle || activeGesture.el !== scope.node) {
      activeGesture = null;
      return { ok: false, mutated: false, error: "unavailable", message: "Click gesture state missing or mismatched." };
    }
    const el = scope.node;
    if (!el.isConnected || isDisabledEl(el)) {
      activeGesture = null;
      return { ok: false, mutated: false, error: "unavailable", message: "Target element is disabled or disconnected." };
    }
    // Check hit at the ORIGINAL prepared coordinates (never chase a moving target!).
    const hit = document.elementFromPoint(activeGesture.x, activeGesture.y);
    if (!hitsTarget(hit, el)) {
      activeGesture = null;
      return {
        ok: false,
        mutated: false,
        error: "unavailable",
        message: "Target element moved, obscured, or shadowed after hover.",
      };
    }
    const cur = resolveNativeActivation(el, hit);
    if (!cur.ok || !fingerprintsEqual(activeGesture.fp, cur.fp)) {
      activeGesture = null;
      return {
        ok: false,
        mutated: false,
        error: (!cur.ok && cur.error) || "unavailable",
        message: "Target native activator or effective destination changed after hover.",
      };
    }
    return { ok: true, value: { x: activeGesture.x, y: activeGesture.y, actionKind: cur.fp.actionKind, namedTargets: cur.fp.namedTargets } };
  }

  function verifyClickAfterPress(payload) {
    const gesture = activeGesture;
    activeGesture = null;
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return { ok: true, value: { intact: false, reason: "disconnected" } };
    if (!gesture || gesture.handle !== payload.handle || gesture.el !== scope.node) {
      return { ok: true, value: { intact: false, reason: "gesture_lost" } };
    }
    const el = scope.node;
    if (isDisabledEl(el)) {
      return { ok: true, value: { intact: false, reason: "disabled_after_press" } };
    }
    const x = Number(payload && payload.x);
    const y = Number(payload && payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: true, value: { intact: false, reason: "invalid_coords" } };
    }
    const hit = document.elementFromPoint(x, y);
    if (!hitsTarget(hit, el)) {
      return { ok: true, value: { intact: false, reason: "covered_after_press" } };
    }
    const cur = resolveNativeActivation(el, hit, "click");
    if (!cur.ok || !fingerprintsEqual(gesture.fp, cur.fp)) {
      return { ok: true, value: { intact: false, reason: "activator_changed_after_press" } };
    }
    return { ok: true, value: { intact: true, reason: "", actionKind: cur.fp.actionKind, namedTargets: cur.fp.namedTargets } };
  }

  async function prepareFocus(payload) {
    activeKeyGesture = null; activeFillGesture = null;
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    const el = scope.node;
    if (isDisabledEl(el)) return { ok: false, mutated: false, error: "invalid_input", message: "Target element is disabled." };
    const mode = payload && payload.mode === "press" ? "press" : "fill";
    const key = payload && typeof payload.key === "string" ? payload.key : "";
    if (mode === "press") {
      const allowed = checkPressAllowlist(el, key);
      if (!allowed.ok) return { ok: false, mutated: false, error: allowed.error, message: allowed.message };
    } else if (!isEditableEl(el)) {
      return { ok: false, mutated: false, error: "invalid_input", message: "Target element is not editable." };
    }
    const clsBefore = targetClassOf(el), before = resolveNativeActivation(el, null, mode);
    if (!before.ok) return { ok: false, mutated: false, error: before.error || "unavailable", message: "Unresolved native activation: " + before.reason };
    const keyCategory = mode === "press" ? ((key === "Tab" || key === "Shift+Tab" || key === "Escape") ? "nav" : "edit") : "";
    const checkVal = mode === "fill" || keyCategory === "edit";
    const preFocusVal = checkVal ? readEditableValue(el) : null;
    try { el.focus({ preventScroll: false }); } catch (_) { try { el.focus(); } catch (_) {} }
    await drainMicrotasks();
    if (!el.isConnected || isDisabledEl(el)) return { ok: false, mutated: false, error: "unavailable", message: "Target element changed after focus." };
    if (document.activeElement !== el) return { ok: false, mutated: false, error: "unavailable", message: "Focus did not land on target element." };
    if (checkVal && readEditableValue(el) !== preFocusVal) return { ok: false, mutated: false, error: "unavailable", message: "Target editable value changed during focus." };
    if (mode === "press") {
      if (targetClassOf(el) !== clsBefore) return { ok: false, mutated: false, error: "unavailable", message: "Target control class changed after focus." };
      const allowedAfter = checkPressAllowlist(el, key);
      if (!allowedAfter.ok) return { ok: false, mutated: false, error: allowedAfter.error, message: allowedAfter.message };
    }
    const after = resolveNativeActivation(el, null, mode);
    if (!after.ok || !fingerprintsEqual(before.fp, after.fp)) return { ok: false, mutated: false, error: (!after.ok && after.error) || "unavailable", message: "Target native activation changed after focus." };
    if (mode === "press") activeKeyGesture = { handle: payload.handle, el, targetClass: clsBefore, keyCategory, fp: after.fp };
    else activeFillGesture = { handle: payload.handle, el, preValue: preFocusVal, fp: after.fp };
    return { ok: true, value: true };
  }

  function verifyKeyAfterDown(payload) {
    const g = activeKeyGesture; activeKeyGesture = null;
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return { ok: true, value: { intact: false, reason: "disconnected" } };
    if (!g || g.handle !== payload.handle || g.el !== scope.node) return { ok: true, value: { intact: false, reason: "key_gesture_lost" } };
    if (!g.el.isConnected) return { ok: true, value: { intact: false, reason: "detached_after_keydown" } };
    if (g.keyCategory === "nav") {
      // Browser-side CDP proof (verify_focus_same_document) authoritatively checks cross-frame focus.
      return { ok: true, value: { intact: true, reason: "", needsDocFocusProof: true } };
    }
    if (isDisabledEl(g.el) || document.activeElement !== g.el) return { ok: true, value: { intact: false, reason: "focus_changed_after_keydown" } };
    if (!isEditableEl(g.el) || targetClassOf(g.el) !== g.targetClass) return { ok: true, value: { intact: false, reason: "editor_changed_after_keydown" } };
    const cur = resolveNativeActivation(g.el, null, "press");
    if (!cur.ok || !fingerprintsEqual(g.fp, cur.fp)) return { ok: true, value: { intact: false, reason: "activator_changed_after_keydown" } };
    return { ok: true, value: { intact: true, reason: "" } };
  }

  function scrollNode(payload) {
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    try {
      scope.node.scrollIntoView({ block: "center", inline: "center" });
    } catch (err) {
      return { ok: false, mutated: false, error: "unavailable", message: String(err) };
    }
    return { ok: true, value: true };
  }

  function drainMicrotasks() {
    return new Promise((resolve) => {
      const mc = new MessageChannel();
      mc.port1.onmessage = () => resolve();
      mc.port2.postMessage(null);
    });
  }

  function setNativeValue(el, text) {
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, text);
    else el.value = text;
  }

  async function applyFill(payload) {
    const fg = activeFillGesture; activeFillGesture = null;
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    const el = scope.node;
    if (!isEditableEl(el)) return { ok: false, mutated: false, error: "invalid_input", message: "Target element is not editable." };
    if (document.activeElement !== el) return { ok: false, mutated: false, error: "unavailable", message: "Focus is not on target element." };
    if (!fg || fg.handle !== payload.handle || fg.el !== el || readEditableValue(el) !== fg.preValue) return { ok: false, mutated: false, error: "unavailable", message: "Target editable value changed before fill." };
    const cur = resolveNativeActivation(el, null, "fill");
    if (!cur.ok || !fingerprintsEqual(fg.fp, cur.fp)) return { ok: false, mutated: false, error: (!cur.ok && cur.error) || "unavailable", message: "Target native activation changed before fill." };
    const text = String(payload && payload.text !== undefined ? payload.text : "");
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    const sensitive = isSensitiveInput(el);
    if (tag === "input" || tag === "textarea") setNativeValue(el, text);
    else el.textContent = text;
    el.dispatchEvent(new Event("input", { bubbles: true, cancelable: false }));
    el.dispatchEvent(new Event("change", { bubbles: true, cancelable: false }));
    await drainMicrotasks();
    if (!el.isConnected || sensitive) return { ok: true, value: { readback: "unavailable" } };
    const actual = tag === "input" || tag === "textarea" ? String(el.value) : String(el.textContent || "");
    return { ok: true, value: { readback: actual === text ? "matched" : "mismatched" } };
  }

  async function applySelectValue(payload) {
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    const el = scope.node;
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (tag !== "select") return { ok: false, mutated: false, error: "invalid_input", message: "selectValue() requires a <select> element." };
    if (el.multiple === true) return { ok: false, mutated: false, error: "invalid_input", message: "selectValue() does not support <select multiple>." };
    if (isDisabledEl(el)) return { ok: false, mutated: false, error: "invalid_input", message: "Target <select> element is disabled." };
    const targetValue = String(payload && payload.value !== undefined ? payload.value : "");
    const matches = [];
    for (let i = 0; i < el.options.length; i += 1) {
      const opt = el.options[i];
      if (!isOptionEffectivelyDisabled(opt) && String(opt.value) === targetValue) matches.push(opt);
    }
    if (matches.length === 0) return { ok: false, mutated: false, error: "not_found", message: "No enabled <option> matches exact value." };
    if (matches.length > 1) return { ok: false, mutated: false, error: "ambiguous", message: "Multiple enabled <option> elements match exact value." };
    const chosen = matches[0];
    chosen.selected = true;
    el.dispatchEvent(new Event("input", { bubbles: true, cancelable: false }));
    el.dispatchEvent(new Event("change", { bubbles: true, cancelable: false }));
    await drainMicrotasks();
    if (!el.isConnected) return { ok: true, value: { readback: "unavailable" } };
    const okSelected = (
      !isDisabledEl(el) &&
      chosen.isConnected &&
      el.contains(chosen) &&
      !isOptionEffectivelyDisabled(chosen) &&
      chosen.selected === true &&
      el.selectedOptions &&
      el.selectedOptions.length === 1 &&
      el.selectedOptions[0] === chosen &&
      String(el.value) === targetValue
    );
    return { ok: true, value: { readback: okSelected ? "matched" : "mismatched" } };
  }

  internal.isDisabledEl = isDisabledEl;
  internal.isEditableEl = isEditableEl;

  globalThis.__icodeV3CallWrite = function(op, payload) {
    if (op === "prepareClick") return prepareClick(payload);
    if (op === "verifyClick") return verifyClick(payload);
    if (op === "verifyClickAfterPress") return verifyClickAfterPress(payload);
    if (op === "verifyKeyAfterDown") return verifyKeyAfterDown(payload);
    if (op === "clearGesture") { activeGesture = null; activeKeyGesture = null; activeFillGesture = null; return { ok: true, value: null }; }
    if (op === "scrollNode") return scrollNode(payload);
    return { ok: false, mutated: false, error: "invalid_input", message: "Unknown DOM runtime op: " + op };
  };

  globalThis.__icodeV3CallAsync = async function(req) {
    if (!req || typeof req !== "object") {
      return { ok: false, mutated: false, error: "protocol_error", message: "Invalid DOM runtime request." };
    }
    resetIfNeeded(String(req.runId || ""), Number(req.docEpoch || 0));
    const op = String(req.op || "");
    const payload = req.payload || {};
    if (op === "prepareFocus") return await prepareFocus(payload);
    if (op === "applyFill") return await applyFill(payload);
    if (op === "applySelectValue") return await applySelectValue(payload);
    return { ok: false, mutated: false, error: "invalid_input", message: "Unknown async DOM runtime op: " + op };
  };
})();
