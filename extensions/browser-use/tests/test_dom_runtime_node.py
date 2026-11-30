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
