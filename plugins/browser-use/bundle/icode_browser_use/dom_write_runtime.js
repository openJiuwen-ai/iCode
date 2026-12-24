// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Write-preparation, single-gesture native activation fingerprint, and mutation helpers
// executed strictly inside the CDP Isolated World under a single combined SHA-256 digest.

(() => {
  "use strict";

  const internal = globalThis.__icodeV3Internal;
  const { resetIfNeeded, resolveScope, isSensitiveInput, isOptionEffectivelyDisabled } = internal;
  const {
    pg, pm, isElem, safeTag, safeNs, safeGetAttr, safeHasAttr, safeGetAttrNS,
    safeMatches, safeClosest, safeText, safeParentEl, safeConnected,
    safeContains, safeRect, safeContentEditable, safeQS,
  } = internal.dom;

  const INTERACTIVE_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab",
    "textbox", "combobox", "listbox", "slider", "spinbutton",
  ]);
  const INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea", "summary", "details"]);
  const FORM_CONTROL_TAGS = new Set(["button", "input", "select", "textarea"]);

  // Ephemeral single-gesture state (never persisted across tool calls or click()/press() invocations).
  let activeGesture = null, activeKeyGesture = null, activeFillGesture = null, activeKeyObserver = null;

  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const XLINK_NS = "http://www.w3.org/1999/xlink";
  const NAV_PRESS_KEYS = new Set(["Tab", "Shift+Tab", "Escape"]);
  const EDIT_NAV_KEYS = new Set([
    "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
  ]);
  const DISCRETE_LABEL_INPUT_TYPES = new Set(["checkbox", "radio", "button", "submit", "reset"]);
  const NON_DOC_FOCUS_TAGS = new Set(["iframe", "frame", "object", "embed"]);
  const NATIVE_ACTIVATOR_TAGS = new Set(["button", "input", "select", "textarea", "summary", "label"]);

  const ps = (proto, prop) => { const d = proto ? Object.getOwnPropertyDescriptor(proto, prop) : null; return d && typeof d.set === "function" ? d.set : null; };
  const elScrollIntoView = pm(Element.prototype, "scrollIntoView");
  const htmlFocus = pm(HTMLElement.prototype, "focus");
  const evDispatch = pm(EventTarget.prototype, "dispatchEvent");
  const nodeTextSet = ps(Node.prototype, "textContent");
  const formActionGet = pg(HTMLFormElement.prototype, "action"), formMethodGet = pg(HTMLFormElement.prototype, "method");
  const formEnctypeGet = pg(HTMLFormElement.prototype, "enctype"), formNoValidateGet = pg(HTMLFormElement.prototype, "noValidate");
  const btnTypeGet = pg(HTMLButtonElement.prototype, "type"), btnNameGet = pg(HTMLButtonElement.prototype, "name"), btnValueGet = pg(HTMLButtonElement.prototype, "value");
  const btnFormGet = pg(HTMLButtonElement.prototype, "form"), btnDisabledGet = pg(HTMLButtonElement.prototype, "disabled"), btnLabelsGet = pg(HTMLButtonElement.prototype, "labels");
  const btnFormActionGet = pg(HTMLButtonElement.prototype, "formAction"), btnFormMethodGet = pg(HTMLButtonElement.prototype, "formMethod"), btnFormEnctypeGet = pg(HTMLButtonElement.prototype, "formEnctype");
  const inpTypeGet = pg(HTMLInputElement.prototype, "type"), inpNameGet = pg(HTMLInputElement.prototype, "name"), inpValueGet = pg(HTMLInputElement.prototype, "value");
  const inpFormGet = pg(HTMLInputElement.prototype, "form"), inpReadOnlyGet = pg(HTMLInputElement.prototype, "readOnly"), inpDisabledGet = pg(HTMLInputElement.prototype, "disabled"), inpLabelsGet = pg(HTMLInputElement.prototype, "labels");
  const inpFormActionGet = pg(HTMLInputElement.prototype, "formAction"), inpFormMethodGet = pg(HTMLInputElement.prototype, "formMethod"), inpFormEnctypeGet = pg(HTMLInputElement.prototype, "formEnctype");
  const selNameGet = pg(HTMLSelectElement.prototype, "name"), selFormGet = pg(HTMLSelectElement.prototype, "form"), selDisabledGet = pg(HTMLSelectElement.prototype, "disabled"), selLabelsGet = pg(HTMLSelectElement.prototype, "labels");
  const selMultipleGet = pg(HTMLSelectElement.prototype, "multiple"), selOptionsGet = pg(HTMLSelectElement.prototype, "options"), selSelectedOptsGet = pg(HTMLSelectElement.prototype, "selectedOptions"), selValueGet = pg(HTMLSelectElement.prototype, "value");
  const optValueGet = pg(HTMLOptionElement.prototype, "value"), optSelectedGet = pg(HTMLOptionElement.prototype, "selected"), optSelectedSet = ps(HTMLOptionElement.prototype, "selected");
  const taNameGet = pg(HTMLTextAreaElement.prototype, "name"), taFormGet = pg(HTMLTextAreaElement.prototype, "form"), taValueGet = pg(HTMLTextAreaElement.prototype, "value"), taReadOnlyGet = pg(HTMLTextAreaElement.prototype, "readOnly"), taDisabledGet = pg(HTMLTextAreaElement.prototype, "disabled"), taLabelsGet = pg(HTMLTextAreaElement.prototype, "labels");
  const lblControlGet = pg(HTMLLabelElement.prototype, "control"), aHrefGet = pg(HTMLAnchorElement.prototype, "href"), areaHrefGet = pg(HTMLAreaElement.prototype, "href");
  const RESERVED_TARGETS = new Set(["", "_self", "_top", "_parent", "_blank"]);
  const readEditableValue = (el) => { const t = safeTag(el); return t === "input" && inpValueGet ? String(inpValueGet.call(el) || "") : t === "textarea" && taValueGet ? String(taValueGet.call(el) || "") : safeText(el); };
  const isNamedTarget = (raw) => { const s = String(raw || ""); return s !== "" && !RESERVED_TARGETS.has(s.toLowerCase()); };
  const isHtmlLink = (el) => safeNs(el) === HTML_NS && (safeTag(el) === "a" || safeTag(el) === "area") && safeHasAttr(el, "href");
  const isHtmlOption = (el) => isElem(el) && safeNs(el) === HTML_NS && (safeTag(el) === "option" || safeTag(el) === "optgroup");
  const hitsHtmlOption = (el) => Boolean(el && (isHtmlOption(el) || isHtmlOption(safeClosest(el, "option, optgroup"))));
  const isHtmlImageInput = (el) => isElem(el) && safeNs(el) === HTML_NS && safeTag(el) === "input" && String(inpTypeGet ? inpTypeGet.call(el) : "").toLowerCase() === "image";
  const isDiscreteLabelControl = (el) => {
    const t = safeTag(el);
    return safeNs(el) === HTML_NS && (t === "button" || (t === "input" && DISCRETE_LABEL_INPUT_TYPES.has(String(inpTypeGet ? inpTypeGet.call(el) : "text").toLowerCase())));
  };
  const clearKeyObserver = () => { if (!activeKeyObserver) return; try { window.removeEventListener("keydown", activeKeyObserver.fn, true); } catch (_) {} activeKeyObserver = null; };
  const isSvgAnchor = (el) => isElem(el) && safeNs(el) === SVG_NS && safeTag(el) === "a" && (safeHasAttr(el, "href") || safeGetAttrNS(el, XLINK_NS, "href") !== null);
  const controlGetter = (tag, b, i, s, t) => (tag === "button" ? b : tag === "input" ? i : tag === "select" ? s : tag === "textarea" ? t : null);
  const safeLabels = (el) => { const lg = controlGetter(safeTag(el), btnLabelsGet, inpLabelsGet, selLabelsGet, taLabelsGet); return lg ? lg.call(el) : null; };
  const safeLabelCtrl = (el) => (safeNs(el) === HTML_NS && safeTag(el) === "label" && lblControlGet ? lblControlGet.call(el) : null);

  function isDisabledEl(el) {
    if (!isElem(el)) return true;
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
    if (!isElem(el) || isDisabledEl(el)) return false;
    const tag = safeTag(el);
    if (safeNs(el) === HTML_NS && (tag === "input" || tag === "textarea")) {
      const ro = tag === "input" ? inpReadOnlyGet : taReadOnlyGet;
      if (ro && ro.call(el)) return false;
      const t = tag === "input" ? String(inpTypeGet ? inpTypeGet.call(el) : "text").toLowerCase() : "";
      return tag === "textarea" || !["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden"].includes(t);
    }
    return safeContentEditable(el);
  }

  const SUBMIT_VALUE_INPUT_TYPES = new Set(["submit", "image", "reset", "button", "checkbox", "radio"]);

  function checkPressAllowlist(el, key) {
    void el;
    if (NAV_PRESS_KEYS.has(key)) return { ok: true };
    if (key === "Enter") {
      return { ok: false, error: "unsupported_capability", message: "Enter key is disabled in v0.3 press(); use fill() for multiline text or explicit click() on the target button." };
    }
    if (key.length === 1 && (key.charCodeAt(0) < 0x20 || key.charCodeAt(0) === 0x7f)) {
      return { ok: false, error: "invalid_input", message: "Control character is not supported in press()." };
    }
    if (key === " " || EDIT_NAV_KEYS.has(key) || key.length === 1) {
      return { ok: false, error: "unsupported_capability", message: "v0.3 press() supports only Tab, Shift+Tab, and Escape; use fill() for text editing or explicit click() on the target control." };
    }
    return { ok: false, error: "invalid_input", message: "Unsupported press key: " + key };
  }

  function isInteractiveEl(el, target) {
    if (!isElem(el)) return false;
    const tag = safeTag(el);
    const ns = safeNs(el);
    if (ns === HTML_NS && INTERACTIVE_TAGS.has(tag)) return true;
    if (ns === HTML_NS && tag === "label" && el !== target && safeLabelCtrl(el) !== target) return true;
    if (isHtmlLink(el) || isSvgAnchor(el)) return true;
    const role = String(safeGetAttr(el, "role") || "").trim().toLowerCase();
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (safeContentEditable(el)) return true;
    const tabIdx = safeGetAttr(el, "tabindex");
    if (tabIdx !== null && Number.isFinite(Number(tabIdx)) && Number(tabIdx) >= 0) return true;
    return false;
  }

  function hitsTarget(hit, target) {
    if (!hit || !target) return false;
    if (hit === target) return true;
    const rawLabelCtrl = safeLabelCtrl(target);
    const labelCtrl = isDiscreteLabelControl(rawLabelCtrl) ? rawLabelCtrl : null;
    if (safeContains(target, hit)) {
      let cur = hit;
      while (cur && cur !== target) {
        if (cur !== labelCtrl && isInteractiveEl(cur, target)) return false;
        cur = safeParentEl(cur);
      }
      return cur === target;
    }
    if (labelCtrl && (hit === labelCtrl || safeContains(labelCtrl, hit))) {
      let cur = hit;
      while (cur && cur !== labelCtrl) {
        if (isInteractiveEl(cur, labelCtrl)) return false;
        cur = safeParentEl(cur);
      }
      return cur === labelCtrl;
    }
    const labels = safeLabels(target);
    if (labels) {
      for (let i = 0; i < labels.length; i += 1) {
        const lbl = labels[i];
        if (hit === lbl) return true;
        if (safeContains(lbl, hit)) {
          let cur = hit;
          while (cur && cur !== lbl) {
            if (isInteractiveEl(cur, target)) return false;
            cur = safeParentEl(cur);
          }
          return cur === lbl;
        }
      }
    }
    return false;
  }

  function getBaseTarget() {
    const base = safeQS(document, "base[target]");
    return base ? String(safeGetAttr(base, "target") || "") : "";
  }

  function findNearestNativeActivator(startEl) {
    let cur = startEl;
    while (cur && isElem(cur)) {
      if (isSvgAnchor(cur) || isHtmlLink(cur)) return cur;
      if (safeNs(cur) === HTML_NS && NATIVE_ACTIVATOR_TAGS.has(safeTag(cur))) return cur;
      cur = safeParentEl(cur);
    }
    return null;
  }

  function resolveActivator(el, hitEl) {
    if (!isElem(el) || !safeConnected(el)) {
      return { ok: false, error: "unavailable", reason: "disconnected" };
    }
    if (hitsHtmlOption(el) || hitsHtmlOption(hitEl)) {
      return { ok: false, error: "unsupported_capability", reason: "option_click_unsupported_use_selectValue" };
    }
    const start = isElem(hitEl) && safeContains(el, hitEl) ? hitEl : el;
    let activator = findNearestNativeActivator(start) || el;
    if (isSvgAnchor(activator)) {
      return { ok: false, error: "unsupported_capability", reason: "svg_link_unsupported" };
    }
    if (safeNs(activator) === HTML_NS && safeTag(activator) === "label") {
      const ctrl = safeLabelCtrl(activator);
      if (safeHasAttr(activator, "for") && !ctrl) {
        return { ok: false, error: "unavailable", reason: "unresolved_label" };
      }
      if (ctrl) activator = ctrl;
    }
    if (isSvgAnchor(activator)) {
      return { ok: false, error: "unsupported_capability", reason: "svg_link_unsupported" };
    }
    if (isHtmlImageInput(activator) || isHtmlImageInput(el) || isHtmlImageInput(hitEl)) {
      return { ok: false, error: "unsupported_capability", reason: "image_input_unsupported" };
    }
    if (!safeConnected(activator) || isDisabledEl(activator)) {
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
    const closestLink = safeClosest(activator, "a[href], area[href]");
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
      if (elScrollIntoView) elScrollIntoView.call(el, { block: "center", inline: "center" });
    } catch (_) {}
    if (!safeConnected(el) || isDisabledEl(el)) {
      return { ok: false, mutated: false, error: "unavailable", message: "Target element changed during scroll." };
    }
    const rect = safeRect(el);
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, mutated: false, error: "unavailable", message: "Target element has zero layout size." };
    }
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      return { ok: false, mutated: false, error: "unavailable", message: "Target element center is outside the viewport." };
    }
    const hit = document.elementFromPoint(x, y);
    if (hitsHtmlOption(hit)) return { ok: false, mutated: false, error: "unsupported_capability", message: "Click center hit an HTML <option>/<optgroup>; use select.selectValue(value) instead." };
    if (!hitsTarget(hit, el)) return { ok: false, mutated: false, error: "unavailable", message: "Target element is obscured or shadowed by another control at its click center." };
    const afterScroll = resolveNativeActivation(el, hit);
    if (!afterScroll.ok || !fingerprintsEqual(before.fp, afterScroll.fp)) return { ok: false, mutated: false, error: (!afterScroll.ok && afterScroll.error) || "unavailable", message: "Target native activation changed during scroll." };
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
    if (!safeConnected(el) || isDisabledEl(el)) {
      activeGesture = null;
      return { ok: false, mutated: false, error: "unavailable", message: "Target element is disabled or disconnected." };
    }
    // Check hit at the ORIGINAL prepared coordinates (never chase a moving target!).
    const hit = document.elementFromPoint(activeGesture.x, activeGesture.y);
    if (hitsHtmlOption(hit)) { activeGesture = null; return { ok: false, mutated: false, error: "unsupported_capability", message: "Click center hit an HTML <option>/<optgroup> after hover; use select.selectValue(value) instead." }; }
    if (!hitsTarget(hit, el)) { activeGesture = null; return { ok: false, mutated: false, error: "unavailable", message: "Target element moved, obscured, or shadowed after hover." }; }
    const cur = resolveNativeActivation(el, hit);
    if (!cur.ok || !fingerprintsEqual(activeGesture.fp, cur.fp)) { activeGesture = null; return { ok: false, mutated: false, error: (!cur.ok && cur.error) || "unavailable", message: "Target native activator or effective destination changed after hover." }; }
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
    if (hitsHtmlOption(hit)) return { ok: true, value: { intact: false, reason: "option_hit_after_press" } };
    if (!hitsTarget(hit, el)) return { ok: true, value: { intact: false, reason: "covered_after_press" } };
    const cur = resolveNativeActivation(el, hit, "click");
    if (!cur.ok || !fingerprintsEqual(gesture.fp, cur.fp)) {
      return { ok: true, value: { intact: false, reason: "activator_changed_after_press" } };
    }
    return { ok: true, value: { intact: true, reason: "", actionKind: cur.fp.actionKind, namedTargets: cur.fp.namedTargets } };
  }

  async function prepareFocus(payload) {
    clearKeyObserver();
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
    const before = resolveNativeActivation(el, null, mode);
    if (!before.ok) return { ok: false, mutated: false, error: before.error || "unavailable", message: "Unresolved native activation: " + before.reason };
    const preFocusVal = mode === "fill" ? readEditableValue(el) : null;
    try { if (htmlFocus) htmlFocus.call(el, { preventScroll: false }); } catch (_) { try { if (htmlFocus) htmlFocus.call(el); } catch (_) {} }
    await drainMicrotasks();
    if (!safeConnected(el) || isDisabledEl(el)) return { ok: false, mutated: false, error: "unavailable", message: "Target element changed after focus." };
    if (document.activeElement !== el) return { ok: false, mutated: false, error: "unavailable", message: "Focus did not land on target element." };
    if (mode === "fill" && readEditableValue(el) !== preFocusVal) return { ok: false, mutated: false, error: "unavailable", message: "Target editable value changed during focus." };
    const after = resolveNativeActivation(el, null, mode);
    if (!after.ok || !fingerprintsEqual(before.fp, after.fp)) return { ok: false, mutated: false, error: (!after.ok && after.error) || "unavailable", message: "Target native activation changed after focus." };
    if (mode === "press") {
      const expectedKey = key === "Shift+Tab" ? "Tab" : key;
      const expectedShift = key === "Shift+Tab";
      const obs = {
        matched: false,
        wrongTarget: false,
        fn: (ev) => {
          if (!ev || !ev.isTrusted || ev.key !== expectedKey || Boolean(ev.shiftKey) !== expectedShift) return;
          const actual = (typeof ev.composedPath === "function" && ev.composedPath()[0]) || ev.target;
          if (actual === el) obs.matched = true;
          else obs.wrongTarget = true;
        },
      };
      window.addEventListener("keydown", obs.fn, true);
      activeKeyObserver = obs;
      activeKeyGesture = { handle: payload.handle, el, obs };
    } else {
      activeFillGesture = { handle: payload.handle, el, preValue: preFocusVal, fp: after.fp };
    }
    return { ok: true, value: true };
  }

  function verifyKeyAfterDown(payload) {
    const g = activeKeyGesture; activeKeyGesture = null;
    clearKeyObserver();
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return { ok: true, value: { intact: false, reason: "disconnected" } };
    if (!g || g.handle !== payload.handle || g.el !== scope.node) return { ok: true, value: { intact: false, reason: "key_gesture_lost" } };
    if (!safeConnected(g.el)) return { ok: true, value: { intact: false, reason: "detached_after_keydown" } };
    if (!g.obs || g.obs.wrongTarget) return { ok: true, value: { intact: false, reason: "keydown_target_mismatch" } };
    if (!g.obs.matched) return { ok: true, value: { intact: false, reason: "keydown_target_unverified" } };
    if (!document.hasFocus()) return { ok: true, value: { intact: false, reason: "top_document_unfocused" } };
    if (NON_DOC_FOCUS_TAGS.has(safeTag(document.activeElement))) return { ok: true, value: { intact: false, reason: "focus_in_child_frame_element" } };
    return { ok: true, value: { intact: true, reason: "", needsDocFocusProof: true } };
  }

  function scrollNode(payload) {
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    try {
      if (!elScrollIntoView) return { ok: false, mutated: false, error: "unavailable", message: "scrollIntoView unavailable." };
      elScrollIntoView.call(scope.node, { block: "center", inline: "center" });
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
    const tag = safeTag(el);
    const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, text);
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
    const tag = safeTag(el);
    const sensitive = isSensitiveInput(el);
    if (tag === "input" || tag === "textarea") setNativeValue(el, text);
    else if (nodeTextSet) nodeTextSet.call(el, text);
    if (evDispatch) {
      evDispatch.call(el, new Event("input", { bubbles: true, cancelable: false }));
      evDispatch.call(el, new Event("change", { bubbles: true, cancelable: false }));
    }
    await drainMicrotasks();
    if (!safeConnected(el) || sensitive) return { ok: true, value: { readback: "unavailable" } };
    const actual = readEditableValue(el);
    return { ok: true, value: { readback: actual === text ? "matched" : "mismatched" } };
  }

  async function applySelectValue(payload) {
    const scope = resolveScope(payload && payload.handle);
    if (!scope.ok) return scope;
    const el = scope.node;
    const tag = safeTag(el);
    if (tag !== "select") return { ok: false, mutated: false, error: "invalid_input", message: "selectValue() requires a <select> element." };
    if (selMultipleGet && selMultipleGet.call(el) === true) return { ok: false, mutated: false, error: "invalid_input", message: "selectValue() does not support <select multiple>." };
    if (isDisabledEl(el)) return { ok: false, mutated: false, error: "invalid_input", message: "Target <select> element is disabled." };
    const targetValue = String(payload && payload.value !== undefined ? payload.value : "");
    const options = selOptionsGet ? selOptionsGet.call(el) : [];
    const matches = [];
    for (let i = 0; i < options.length; i += 1) {
      const opt = options[i];
      if (!isOptionEffectivelyDisabled(opt) && String(optValueGet ? optValueGet.call(opt) : "") === targetValue) matches.push(opt);
    }
    if (matches.length === 0) return { ok: false, mutated: false, error: "not_found", message: "No enabled <option> matches exact value." };
    if (matches.length > 1) return { ok: false, mutated: false, error: "ambiguous", message: "Multiple enabled <option> elements match exact value." };
    const chosen = matches[0];
    if (optSelectedSet) optSelectedSet.call(chosen, true);
    if (evDispatch) {
      evDispatch.call(el, new Event("input", { bubbles: true, cancelable: false }));
      evDispatch.call(el, new Event("change", { bubbles: true, cancelable: false }));
    }
    await drainMicrotasks();
    if (!safeConnected(el)) return { ok: true, value: { readback: "unavailable" } };
    const selectedOpts = selSelectedOptsGet ? selSelectedOptsGet.call(el) : null;
    const okSelected = (
      !isDisabledEl(el) &&
      safeConnected(chosen) &&
      safeContains(el, chosen) &&
      !isOptionEffectivelyDisabled(chosen) &&
      Boolean(optSelectedGet && optSelectedGet.call(chosen)) &&
      Boolean(selectedOpts && selectedOpts.length === 1 && selectedOpts[0] === chosen) &&
      String(selValueGet ? selValueGet.call(el) : "") === targetValue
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
    if (op === "clearGesture") { clearKeyObserver(); activeGesture = null; activeKeyGesture = null; activeFillGesture = null; return { ok: true, value: null }; }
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
