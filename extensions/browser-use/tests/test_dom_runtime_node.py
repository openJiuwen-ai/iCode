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
