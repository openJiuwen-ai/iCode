# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Fast Tier-0 Node unit tests for ``dom_runtime.js`` pure rules, redaction, and pagination."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from icode_browser_use.driver.observe import _is_sensitive_autocomplete

DOM_RUNTIME_PATH = Path(__file__).resolve().parents[1] / "src" / "icode_browser_use" / "dom_runtime.js"
NODE_EXE = shutil.which("node")


def _run_node(script: str) -> dict[str, object]:
    assert NODE_EXE is not None
    proc = subprocess.run(
        [NODE_EXE, "-e", script, str(DOM_RUNTIME_PATH)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=10,
        check=False,
    )
    assert proc.returncode == 0, f"Node failed ({proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    return json.loads(proc.stdout)


@pytest.mark.skipif(NODE_EXE is None, reason="Node.js is not installed")
def test_query_window_across_roots_and_stable_after_dom_mutation() -> None:
    result = _run_node("""
let now = 0, changed;
globalThis.performance = { now: () => now };
globalThis.MutationObserver = class {
  constructor(cb) { changed = cb; }
  observe() {}
};
globalThis.window = {location: {href: 'https://example.test'}};
function root(start, count, children) {
  const rows = Array.from({length:count}, (_,i) => ({
    nodeType:1, tagName:'DIV', getAttribute: key => key==='id' ? String(start+i) : null,
  }));
  return {readyState:'interactive',querySelectorAll(sel) { return sel==='*' ? children : rows; }};
}
const frame = root(10000, 2, []);
const shadow = root(9999, 1, []);
globalThis.document = root(0, 9999, [{shadowRoot:shadow}, {tagName:'IFRAME',contentDocument:frame}]);
require(process.argv[1]);
const rt=globalThis.__icodeBrowserV2;
const page=rt.queryDom('div',[{key:'id',mode:'attr',attr:'id'}],'',false,9998,3);
const quiet=()=>rt.checkWait('stable','','');
const stable=[quiet()];
now=81; stable.push(quiet()); changed(); stable.push(quiet());
now=162; stable.push(quiet());
console.log(JSON.stringify({page,stable}));
""")
    assert result["stable"] == [False, True, False, True]
    assert result["page"] == {
        "ok": True,
        "url": "https://example.test",
        "totalMatched": 10002,
        "scanCapped": True,
        "items": [{"index": i, "id": str(i)} for i in (9998, 9999, 10000)],
    }


@pytest.mark.skipif(NODE_EXE is None, reason="Node.js is not installed")
def test_dom_runtime_js_parity_sensitive_autocomplete_and_controls() -> None:
    """JS and Python sensitive autocomplete rules must stay in 1:1 parity across multi-token values."""
    samples = [
        ("section-blue billing cc-number", True),
        ("shipping cc-exp-month", True),
        ("section-auth one-time-code", True),
        ("current-password", True),
        ("new-password", True),
        ("webauthn current-password", True),
        ("username", False),
        ("section-profile email", False),
        ("given-name", False),
        ("", False),
    ]
    for raw, expected in samples:
        assert _is_sensitive_autocomplete(raw) is expected

    script = f"""
const fs = require("fs");
const vm = require("vm");
const code = fs.readFileSync(process.argv[1], "utf8");
const sandbox = {{ globalThis: {{}}, document: {{}}, window: {{ location: {{ href: "https://t.test" }} }} }};
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);
const api = sandbox.__icodeBrowserV2._test;
const samples = {json.dumps(samples)};
const acResults = samples.map(([raw]) => api.isSensitiveAutocomplete(raw));
const mkEl = (tag, attrs = {{}}, extra = {{}}) => ({{
  nodeType: 1,
  tagName: tag.toUpperCase(),
  type: attrs.type || "",
  getAttribute: (k) => (k in attrs ? attrs[k] : null),
  closest: extra.closest || (() => null),
  ...extra,
}});
const pwdInput = mkEl("input", {{ type: "password" }});
const ccSelect = mkEl("select", {{ autocomplete: "section-pay billing cc-exp-year" }});
const ccOptgroup = mkEl("optgroup", {{ label: "Years" }}, {{ parentElement: ccSelect }});
const ccOption = mkEl("option", {{}}, {{ parentElement: ccOptgroup }});
const ccNestedSpan = mkEl("span", {{}}, {{ parentElement: ccOption }});
const otpArea = mkEl("textarea", {{ autocomplete: "section-otp one-time-code" }});
const normalInput = mkEl("input", {{ type: "text", autocomplete: "email" }});
console.log(JSON.stringify({{
  acResults,
  pwd: api.isInsideSensitiveControl(pwdInput),
  ccSelect: api.isInsideSensitiveControl(ccSelect),
  ccOptgroup: api.isInsideSensitiveControl(ccOptgroup),
  ccOption: api.isInsideSensitiveControl(ccOption),
  ccNestedSpan: api.isInsideSensitiveControl(ccNestedSpan),
  otpArea: api.isInsideSensitiveControl(otpArea),
  normal: api.isInsideSensitiveControl(normalInput),
}}));
"""
    res = _run_node(script)
    assert res["acResults"] == [expected for _, expected in samples]
    assert res["pwd"] is True
    assert res["ccSelect"] is True
    assert res["ccOptgroup"] is True
    assert res["ccOption"] is True
    assert res["ccNestedSpan"] is True
    assert res["otpArea"] is True
    assert res["normal"] is False


@pytest.mark.skipif(NODE_EXE is None, reason="Node.js is not installed")
def test_dom_runtime_js_container_redaction_validation_and_emoji_pagination() -> None:
    """Verify container readSafeText redaction, valuesMatchInput rules, and Unicode code-point slicing."""
    script = r"""
const fs = require("fs");
const vm = require("vm");
const code = fs.readFileSync(process.argv[1], "utf8");
const sandbox = { globalThis: {}, document: {}, window: { location: { href: "https://t.test" } } };
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);
const rt = sandbox.__icodeBrowserV2;
const api = rt._test;

// Build a container holding public copy + a sensitive textarea with prefilled secret text.
const secretArea = {
  nodeType: 1,
  tagName: "TEXTAREA",
  value: "SECRET-OTP-991",
  textContent: "SECRET-OTP-991",
  getAttribute: (k) => (k === "autocomplete" ? "billing one-time-code" : null),
  querySelectorAll: () => [],
  childNodes: [],
};
const container = {
  nodeType: 1,
  tagName: "DIV",
  textContent: "Public notice SECRET-OTP-991 end",
  innerText: "Public notice SECRET-OTP-991 end",
  getAttribute: () => null,
  querySelectorAll: () => [secretArea],
  childNodes: [
    { nodeType: 3, nodeValue: "Public notice" },
    secretArea,
    { nodeType: 3, nodeValue: "end" },
  ],
};

// Emoji surrogate-pair pagination via readTextOn.
const emojiNode = {
  nodeType: 1,
  isConnected: true,
  innerText: "A😀B🎉C",
  textContent: "A😀B🎉C",
};
const page1 = rt.readTextOn(emojiNode, 0, 2);
const page2 = rt.readTextOn(emojiNode, 2, 3);

// readTextOn must also redact sensitive textarea/select subtrees while preserving public text.
const readContainer = { ...container, isConnected: true };
const readSecret = rt.readTextOn(readContainer, 0, 500);

// Slotted Shadow DOM hit-test: open slot (assignedSlot) and closed slot (slot.assignedNodes).
const openSlot = { nodeType: 1, tagName: "SLOT", contains: () => false };
const openBtn = {
  nodeType: 1,
  tagName: "BUTTON",
  contains: (x) => x === openSlot,
  querySelectorAll: () => [openSlot],
};
const openSpan = { nodeType: 1, tagName: "SPAN", assignedSlot: openSlot, parentNode: null };
const openNested = { nodeType: 1, tagName: "B", parentNode: openSpan };

const closedNested = { nodeType: 1, tagName: "B", parentNode: null };
const closedSpan = {
  nodeType: 1,
  tagName: "SPAN",
  assignedSlot: null,
  parentNode: null,
  contains: (x) => x === closedNested,
};
closedNested.parentNode = closedSpan;
const closedSlot = {
  nodeType: 1,
  tagName: "SLOT",
  assignedNodes: () => [closedSpan],
};
const closedBtn = {
  nodeType: 1,
  tagName: "BUTTON",
  contains: () => false,
  querySelectorAll: (sel) => (sel === "slot" ? [closedSlot] : []),
};
const overlayDiv = { nodeType: 1, tagName: "DIV", parentNode: null };

console.log(JSON.stringify({
  safeNorm: api.readSafeText(container, false),
  safeExact: api.readSafeText(container, true),
  readSecretText: readSecret.text,
  openSlotHit: api.isSameOrLabelFor(openNested, openBtn),
  closedSlotHit: api.isSameOrLabelFor(closedNested, closedBtn),
  overlayHit: api.isSameOrLabelFor(overlayDiv, closedBtn),
  numOk: api.valuesMatchInput("number", " 42.0 ", "42"),
  numBad: api.valuesMatchInput("number", "abc", ""),
  colorOk: api.valuesMatchInput("color", "#AABBCC", "#aabbcc"),
  page1,
  page2,
}));
"""
    res = _run_node(script)
    assert res["safeNorm"] == "Public notice [REDACTED] end"
    assert res["safeExact"] == "Public notice[REDACTED]end"
    assert "SECRET-OTP-991" not in str(res["safeNorm"])
    assert "SECRET-OTP-991" not in str(res["safeExact"])
    assert "SECRET-OTP-991" not in str(res["readSecretText"])
    assert "Public notice" in str(res["readSecretText"]) and "[REDACTED]" in str(res["readSecretText"])
    assert res["openSlotHit"] is True
    assert res["closedSlotHit"] is True
    assert res["overlayHit"] is False
    assert res["numOk"] is True
    assert res["numBad"] is False
    assert res["colorOk"] is True
    assert res["page1"] == {"ok": True, "text": "A😀", "totalChars": 5}
    assert res["page2"] == {"ok": True, "text": "B🎉C", "totalChars": 5}


@pytest.mark.skipif(NODE_EXE is None, reason="Node.js is not installed")
def test_dom_runtime_display_contents_preserves_visible_text_and_respects_hidden_ancestors() -> None:
    """checkVisibility() returns false for display: contents; readSafeText must keep visible children without leaking hidden ones."""
    script = """
const fs = require("fs");
const vm = require("vm");
const code = fs.readFileSync(process.argv[1], "utf8");
const sandbox = { globalThis: {}, document: {}, window: { location: { href: "https://t.test" } } };
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);
const rt = sandbox.__icodeBrowserV2;
const api = rt._test;
const styles = new Map();
const win = { getComputedStyle: (el) => styles.get(el) || { display: "block", visibility: "visible", contentVisibility: "visible" } };
const doc = { defaultView: win };

function makeEl(tag, { style, visible = true, open = false, innerText = "", textContent = "", attrs = {}, children = [] } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    ownerDocument: doc,
    parentElement: null,
    parentNode: null,
    childNodes: [],
    children: [],
    open,
    innerText,
    textContent,
    type: attrs.type || "",
    value: attrs.value || "",
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    querySelectorAll: () => [],
    checkVisibility: () => visible,
  };
  if (style) styles.set(el, { display: "block", visibility: "visible", contentVisibility: "visible", ...style });
  for (const ch of children) {
    ch.parentNode = el;
    if (ch.nodeType === 1) {
      ch.parentElement = el;
      el.children.push(ch);
    }
    el.childNodes.push(ch);
  }
  return el;
}

const visibleP = makeEl("p", { innerText: "Visible Body", textContent: "Visible Body", visible: true });
const hiddenSpan = makeEl("span", { style: { display: "none" }, innerText: "Hidden Span", textContent: "Hidden Span", visible: false });
const styleTag = makeEl("style", { textContent: ".secret-css{}", visible: false });
// Per W3C CSSOM View, display: contents has no box -> checkVisibility() is always false, and innerText falls back to textContent.
const contentsDiv = makeEl("div", {
  style: { display: "contents" },
  visible: false,
  innerText: "Visible Body Hidden Span .secret-css{}",
  textContent: "Visible Body Hidden Span .secret-css{}",
  children: [visibleP, hiddenSpan, styleTag],
});
const body = makeEl("body", { visible: true, children: [contentsDiv] });

const hiddenInnerP = makeEl("p", { innerText: "Must Stay Hidden", visible: false });
const hiddenContents = makeEl("div", {
  style: { display: "contents" },
  visible: false,
  children: [hiddenInnerP],
});
makeEl("div", { style: { display: "none" }, visible: false, children: [hiddenContents] });

const closedDetailsContents = makeEl("div", {
  style: { display: "contents" },
  visible: false,
  children: [{ nodeType: 3, nodeValue: "Closed Details Secret", parentElement: null, parentNode: null }],
});
closedDetailsContents.childNodes[0].parentElement = closedDetailsContents;
closedDetailsContents.childNodes[0].parentNode = closedDetailsContents;
const summaryEl = makeEl("summary", { innerText: "Summary Title", visible: true });
makeEl("details", { open: false, visible: true, children: [summaryEl, closedDetailsContents] });

const pwd = makeEl("input", { attrs: { type: "password", value: "S3CR3T" }, visible: true });
const pwdPage = makeEl("body", { visible: true, children: [pwd, contentsDiv] });
pwdPage.querySelectorAll = () => [pwd];
contentsDiv.parentElement = pwdPage;
contentsDiv.parentNode = pwdPage;

console.log(JSON.stringify({
  directContents: api.readSafeText(contentsDiv, false, true),
  hiddenAncestorContents: api.readSafeText(hiddenContents, false, true),
  closedDetailsContents: api.readSafeText(closedDetailsContents, false, true),
  pwdPageText: api.readSafeText(pwdPage, false, true),
  isContentsHidden: api.isHiddenByLayout(contentsDiv),
  isHiddenAncestorHidden: api.isHiddenByLayout(hiddenContents),
  isClosedDetailsHidden: api.isHiddenByLayout(closedDetailsContents),
  bodyOk: Boolean(body),
}));
"""
    res = _run_node(script)
    assert res["isContentsHidden"] is False
    assert res["isHiddenAncestorHidden"] is True
    assert res["isClosedDetailsHidden"] is True
    assert res["directContents"] == "Visible Body"
    assert res["hiddenAncestorContents"] == ""
    assert res["closedDetailsContents"] == ""
    assert "Visible Body" in str(res["pwdPageText"])
    assert "Hidden Span" not in str(res["pwdPageText"])
    assert "secret-css" not in str(res["pwdPageText"])
    assert "S3CR3T" not in str(res["pwdPageText"])


@pytest.mark.skipif(NODE_EXE is None, reason="Node.js is not installed")
def test_dom_runtime_query_display_contents_and_flat_tree_shadow_slot_visibility() -> None:
    """Verify isVisibleForQuery on display:contents rows and flat-tree assignedSlot/unslotted/fallback checks."""
    script = """
const fs = require("fs");
const vm = require("vm");
const code = fs.readFileSync(process.argv[1], "utf8");
const sandbox = { globalThis: {}, document: {}, window: { location: { href: "https://t.test" } } };
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);
const api = sandbox.__icodeBrowserV2._test;
const styles = new Map();
const win = {
  getComputedStyle: (el) => styles.get(el) || { display: "block", visibility: "visible", opacity: "1", contentVisibility: "visible" },
};
const doc = { defaultView: win };

function makeEl(tag, { style, rect = { width: 100, height: 20 }, open = false, children = [], assignedSlot = null, shadowRoot = null, assigned = null } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    ownerDocument: doc,
    parentElement: null,
    parentNode: null,
    childNodes: [],
    children: [],
    open,
    assignedSlot,
    shadowRoot,
    getBoundingClientRect: () => rect,
    getAttribute: () => null,
    querySelectorAll: () => [],
  };
  if (assigned !== null) el.assignedNodes = () => assigned;
  if (style) styles.set(el, { display: "block", visibility: "visible", opacity: "1", contentVisibility: "visible", ...style });
  for (const ch of children) {
    ch.parentNode = el;
    if (ch.nodeType === 1) {
      ch.parentElement = el;
      el.children.push(ch);
    } else if (ch.nodeType === 3) {
      ch.parentElement = el;
    }
    el.childNodes.push(ch);
  }
  return el;
}

const makeText = (val, extra = {}) => ({ nodeType: 3, nodeValue: val, ownerDocument: doc, parentElement: null, parentNode: null, ...extra });

// 1. CSS Grid display: contents rows: visible cells, direct text, nested contents, all-hidden children, hidden/opacity-0 ancestors, visibility override.
const visCell = makeEl("div", { rect: { width: 80, height: 20 }, children: [makeText("Alice")] });
const gridRowVis = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [visCell] });

const gridRowDirectText = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [makeText("Direct Row")] });
const gridRowEmpty = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [makeText("   ")] });
const hiddenCell = makeEl("div", { style: { display: "none" }, rect: { width: 0, height: 0 }, children: [makeText("Hidden")] });
const gridRowAllHidden = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [hiddenCell] });

const nestedCell = makeEl("div", { rect: { width: 50, height: 20 }, children: [makeText("Nested")] });
const nestedInner = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [nestedCell] });
const gridRowNested = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [nestedInner] });

const op0Child = makeEl("div", { rect: { width: 50, height: 20 }, children: [makeText("Op0")] });
const op0Contents = makeEl("div", { style: { display: "contents" }, rect: { width: 0, height: 0 }, children: [op0Child] });
makeEl("div", { style: { opacity: "0" }, children: [op0Contents] });

const visOvrChild = makeEl("div", { style: { visibility: "visible" }, rect: { width: 50, height: 20 }, children: [makeText("Ovr")] });
const visOvrContents = makeEl("div", { style: { display: "contents", visibility: "hidden" }, rect: { width: 0, height: 0 }, children: [visOvrChild] });
makeEl("div", { style: { visibility: "hidden" }, children: [visOvrContents] });

const visHidOnlyChild = makeEl("div", { style: { visibility: "hidden" }, rect: { width: 50, height: 20 }, children: [makeText("Hid")] });
const visHidContents = makeEl("div", { style: { display: "contents", visibility: "hidden" }, rect: { width: 0, height: 0 }, children: [makeText("DirectHid"), visHidOnlyChild] });
makeEl("div", { style: { visibility: "hidden" }, children: [visHidContents] });

// 2. Shadow DOM flat-tree slotting: hidden open slot, nested hidden slot, visible open slot, unslotted light child, overridden fallback.
const hiddenSlot = makeEl("slot", { style: { display: "contents" }, rect: { width: 0, height: 0 } });
const hiddenSlotWrap = makeEl("div", { style: { display: "none" }, rect: { width: 0, height: 0 }, children: [hiddenSlot] });
const hiddenHostSr = { host: null, childNodes: [hiddenSlotWrap] };
hiddenSlotWrap.parentNode = hiddenHostSr;
const slottedHiddenDc = makeEl("div", {
  style: { display: "contents" },
  rect: { width: 0, height: 0 },
  assignedSlot: hiddenSlot,
  children: [makeText("Hidden Slot Direct Text")],
});
const hiddenHost = makeEl("div", { shadowRoot: hiddenHostSr, children: [slottedHiddenDc] });
hiddenHostSr.host = hiddenHost;

// Nested slots: outerSlot -> innerSlot -> display:none wrapper.
const innerHiddenSlot = makeEl("slot", { style: { display: "contents" }, rect: { width: 0, height: 0 } });
makeEl("div", { style: { display: "none" }, rect: { width: 0, height: 0 }, children: [innerHiddenSlot] });
const outerSlot = makeEl("slot", { style: { display: "contents" }, rect: { width: 0, height: 0 }, assignedSlot: innerHiddenSlot });
const nestedSlottedDc = makeEl("div", {
  style: { display: "contents" },
  rect: { width: 0, height: 0 },
  assignedSlot: outerSlot,
  children: [makeText("Nested Hidden Slot Text")],
});
makeEl("div", { shadowRoot: { childNodes: [outerSlot] }, children: [nestedSlottedDc] });

// Visible open slot.
const visSlot = makeEl("slot", { style: { display: "contents" }, rect: { width: 0, height: 0 } });
const visSlotWrap = makeEl("div", { children: [visSlot] });
const visHostSr = { host: null, childNodes: [visSlotWrap] };
visSlotWrap.parentNode = visHostSr;
const slottedVisDc = makeEl("div", {
  style: { display: "contents" },
  rect: { width: 0, height: 0 },
  assignedSlot: visSlot,
  children: [makeText("Visible Slot Direct Text")],
});
const visHost = makeEl("div", { shadowRoot: visHostSr, children: [slottedVisDc] });
visHostSr.host = visHost;

// Unslotted light DOM child under shadow host (assignedSlot === null).
const unslottedDc = makeEl("div", {
  style: { display: "contents" },
  rect: { width: 0, height: 0 },
  children: [makeText("Unslotted Secret")],
});
makeEl("div", { shadowRoot: { childNodes: [] }, children: [unslottedDc] });

// Overridden <slot> fallback child (slot has assigned nodes).
const fallbackDc = makeEl("div", {
  style: { display: "contents" },
  rect: { width: 0, height: 0 },
  children: [makeText("Fallback Secret")],
});
makeEl("slot", { style: { display: "contents" }, rect: { width: 0, height: 0 }, assigned: [visCell], children: [fallbackDc] });

console.log(JSON.stringify({
  gridRowVis: api.isVisibleForQuery(gridRowVis),
  gridRowVisBox: api.isVisible(gridRowVis),
  gridRowDirectText: api.isVisibleForQuery(gridRowDirectText),
  gridRowEmpty: api.isVisibleForQuery(gridRowEmpty),
  gridRowAllHidden: api.isVisibleForQuery(gridRowAllHidden),
  gridRowNested: api.isVisibleForQuery(gridRowNested),
  op0Contents: api.isVisibleForQuery(op0Contents),
  visOvrContents: api.isVisibleForQuery(visOvrContents),
  visHidContents: api.isVisibleForQuery(visHidContents),
  slottedHiddenLayout: api.isHiddenByLayout(slottedHiddenDc),
  slottedHiddenRead: api.readSafeText(slottedHiddenDc, false, true),
  slottedHiddenQuery: api.isVisibleForQuery(slottedHiddenDc),
  nestedSlottedLayout: api.isHiddenByLayout(nestedSlottedDc),
  nestedSlottedRead: api.readSafeText(nestedSlottedDc, false, true),
  slottedVisLayout: api.isHiddenByLayout(slottedVisDc),
  slottedVisRead: api.readSafeText(slottedVisDc, false, true),
  slottedVisQuery: api.isVisibleForQuery(slottedVisDc),
  unslottedLayout: api.isHiddenByLayout(unslottedDc),
  unslottedRead: api.readSafeText(unslottedDc, false, true),
  fallbackLayout: api.isHiddenByLayout(fallbackDc),
  fallbackRead: api.readSafeText(fallbackDc, false, true),
}));
"""
    res = _run_node(script)
    assert res["gridRowVis"] is True
    assert res["gridRowVisBox"] is False  # Box hit-target still requires a real box.
    assert res["gridRowDirectText"] is True
    assert res["gridRowEmpty"] is False
    assert res["gridRowAllHidden"] is False
    assert res["gridRowNested"] is True
    assert res["op0Contents"] is False
    assert res["visOvrContents"] is True
    assert res["visHidContents"] is False
    assert res["slottedHiddenLayout"] is True
    assert res["slottedHiddenRead"] == ""
    assert res["slottedHiddenQuery"] is False
    assert res["nestedSlottedLayout"] is True
    assert res["nestedSlottedRead"] == ""
    assert res["slottedVisLayout"] is False
    assert res["slottedVisRead"] == "Visible Slot Direct Text"
    assert res["slottedVisQuery"] is True
    assert res["unslottedLayout"] is True
    assert res["unslottedRead"] == ""
    assert res["fallbackLayout"] is True
    assert res["fallbackRead"] == ""
