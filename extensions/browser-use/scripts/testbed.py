# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unified local multi-route HTTP testbed (L1–L4 composite pages + Ground-Truth counters).

Serves both Tier 1 (deterministic Chrome gates) and Tier 2A (local LLM benchmarks) from one
build-once stdlib server so no ad-hoc ``*_smoke.py`` scripts are ever needed.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import threading
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Self
from urllib.parse import parse_qs, urlsplit

L3_CATEGORIES = ("Laptops", "Audio", "Monitors", "Storage")
L4_VERIFY_CODE = "VERIFY-8429"
L4_SLOW_ASSET_SECONDS = 15.0
L3_TOTAL_PRODUCTS = 300
L3_SPEC_ROWS = 60


def catalog_products() -> list[dict[str, Any]]:
    """Deterministic 300-item catalog shared by the page script and Tier-2A Ground-Truth checks."""
    items: list[dict[str, Any]] = []
    for idx in range(1, L3_TOTAL_PRODUCTS + 1):
        category = L3_CATEGORIES[(idx - 1) % len(L3_CATEGORIES)]
        price = 120 + ((idx * 37) % 880)
        in_stock = idx % 5 != 0
        items.append(
            {
                "id": f"P{idx:03d}",
                "name": f"{category} Model {idx:03d}",
                "category": category,
                "price": price,
                "in_stock": in_stock,
            }
        )
    return items


def expected_l2_answer(question: str) -> str:
    digest = hashlib.sha256(question.strip().encode("utf-8")).hexdigest()[:6].upper()
    return f"ALPHA-{digest}"


def expected_l3_sku(row_index: int) -> tuple[str, str]:
    """Return ``(exact_sku_with_nbsp, exact_spec_with_double_space)`` for 1-based row *row_index*."""
    mem = 8 * (1 + (row_index % 4))
    return f"SKU\u00a0-{row_index:03d}", f"{mem}GB  DDR5"


@dataclass
class TestbedState:
    """Thread-safe server-side Ground-Truth store."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    l1_submissions: list[dict[str, Any]] = field(default_factory=list)
    l1_drop_submissions: list[dict[str, Any]] = field(default_factory=list)
    l2_submissions: list[dict[str, Any]] = field(default_factory=list)
    l3_cart: list[dict[str, Any]] = field(default_factory=list)
    l4_verifications: list[dict[str, Any]] = field(default_factory=list)
    l4_canvas_clicks: list[dict[str, Any]] = field(default_factory=list)
    asset_requests: int = 0

    def reset(self) -> None:
        with self.lock:
            self.l1_submissions.clear()
            self.l1_drop_submissions.clear()
            self.l2_submissions.clear()
            self.l3_cart.clear()
            self.l4_verifications.clear()
            self.l4_canvas_clicks.clear()
            self.asset_requests = 0

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                "l1_submissions": list(self.l1_submissions),
                "l1_drop_submissions": list(self.l1_drop_submissions),
                "l2_submissions": list(self.l2_submissions),
                "l3_cart": list(self.l3_cart),
                "l4_verifications": list(self.l4_verifications),
                "l4_canvas_clicks": list(self.l4_canvas_clicks),
                "asset_requests": self.asset_requests,
            }


_L1_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><title>L1 Batch Form &amp; Guard</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 0 24px 80px; }
  header.sticky { position: sticky; top: 0; height: 64px; background: #1e293b; color: #fff;
    display: flex; align-items: center; justify-content: space-between; padding: 0 16px; z-index: 100; }
  main { max-width: 720px; margin: 24px auto; }
  .field { margin: 14px 0; display: flex; flex-direction: column; gap: 4px; }
  #notes-editor { min-height: 56px; border: 1px solid #94a3b8; padding: 8px; border-radius: 4px; }
  #region-listbox { position: absolute; background: #fff; border: 1px solid #475569; z-index: 50;
    list-style: none; margin: 0; padding: 4px 0; min-width: 220px; }
  #region-listbox [role="option"] { padding: 6px 12px; cursor: pointer; }
  #region-listbox [role="option"]:hover { background: #e2e8f0; }
  .spacer { height: 220px; }
</style>
</head>
<body>
<header class="sticky" role="banner">
  <span>Portal Header</span>
  <button id="sticky-help" type="button">Header Help</button>
</header>
<main>
  <h1>Application Form</h1>
  <div id="l1-receipt" role="status"></div>
  <div class="field"><label for="full-name">Full Name</label><input id="full-name" type="text"></div>
  <div class="field"><label for="start-date">Start Date</label><input id="start-date" type="date"></div>
  <div class="field"><label for="priority">Priority</label>
    <input id="priority" type="range" min="1" max="5" value="3"></div>
  <div class="field"><label for="department">Department</label>
    <select id="department">
      <option value="">Select department</option>
      <option value="Engineering">Engineering</option>
      <option value="Operations">Operations</option>
      <option value="Finance">Finance</option>
      <option value="Research">Research</option>
    </select></div>
  <div class="field"><label for="region-combo">Region</label>
    <input id="region-combo" type="text" role="combobox" aria-label="Region"
      aria-expanded="false" aria-controls="region-listbox" readonly placeholder="Choose region"></div>
  <div class="field"><label for="notes-editor">Notes</label>
    <div id="notes-editor" contenteditable="true" role="textbox" aria-label="Notes"></div></div>
  <div class="spacer" aria-hidden="true"></div>
  <section aria-label="Confirmation"><div id="closed-submit-host"></div></section>
</main>
<script>
(() => {
  const mode = new URLSearchParams(location.search).get("mode") || "normal";
  const combo = document.getElementById("region-combo");
  const regions = ["North America", "Europe", "Asia Pacific"];
  let portal = null;
  function closePortal() {
    if (portal) { portal.remove(); portal = null; }
    combo.setAttribute("aria-expanded", "false");
  }
  combo.addEventListener("click", () => {
    if (portal) { closePortal(); return; }
    const rect = combo.getBoundingClientRect();
    portal = document.createElement("div");
    portal.id = "region-listbox";
    portal.setAttribute("role", "listbox");
    portal.style.left = (rect.left + window.scrollX) + "px";
    portal.style.top = (rect.bottom + window.scrollY) + "px";
    for (const name of regions) {
      const opt = document.createElement("div");
      opt.setAttribute("role", "option");
      opt.textContent = name;
      opt.addEventListener("click", () => { combo.value = name; closePortal(); });
      portal.appendChild(opt);
    }
    document.body.appendChild(portal);
    combo.setAttribute("aria-expanded", "true");
  });

  const shadow = document.getElementById("closed-submit-host").attachShadow({ mode: "closed" });
  const wrap = document.createElement("div");
  const lbl = document.createElement("label");
  const cb = document.createElement("input");
  cb.id = "confirm-box"; cb.type = "checkbox";
  lbl.appendChild(cb); lbl.appendChild(document.createTextNode(" I confirm"));
  const btn = document.createElement("button");
  btn.id = "submit-btn"; btn.type = "button"; btn.textContent = "Submit Application";
  btn.style.marginLeft = "12px";
  wrap.appendChild(lbl); wrap.appendChild(btn); shadow.appendChild(wrap);

  btn.addEventListener("click", async () => {
    const status = document.getElementById("l1-receipt");
    if (!cb.checked) { status.textContent = "Error: confirmation required"; return; }
    if (!window.confirm("Confirm submission?")) { status.textContent = "Cancelled"; return; }
    const payload = {
      full_name: document.getElementById("full-name").value,
      start_date: document.getElementById("start-date").value,
      priority: Number(document.getElementById("priority").value),
      department: document.getElementById("department").value,
      region: combo.value,
      notes: document.getElementById("notes-editor").textContent.trim(),
      confirmed: cb.checked,
    };
    try {
      const resp = await fetch("/api/l1-submit?mode=" + encodeURIComponent(mode), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      if (!resp.ok) { status.textContent = "Submission error: " + resp.status; return; }
      const data = await resp.json();
      status.textContent = "Receipt: " + data.receipt;
    } catch (_err) {
      status.textContent = "Submission dropped";
    }
  });
})();
</script>
</body></html>
"""

_L2_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><title>L2 Dynamic SPA &amp; Streaming</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px 24px; }
  aside#ticker { background: #fef3c7; padding: 8px 12px; margin-bottom: 16px; font-size: 14px; }
  #stream-output { min-height: 80px; border: 1px solid #cbd5e1; padding: 12px; margin-top: 12px; }
</style>
</head>
<body>
<aside id="ticker" aria-label="Live Ticker">Promo #0</aside>
<main id="spa-root" data-hydrated="false">
  <h1>Workspace Hub</h1>
  <button id="sort-recent" type="button">Sort Recent</button>
  <button id="open-assistant" type="button">Open Live Assistant</button>
</main>
<script>
(() => {
  let ticks = 0;
  setInterval(() => {
    ticks += 1;
    const el = document.getElementById("ticker");
    if (el) el.textContent = "Promo #" + ticks;
  }, 80);

  function renderAssistant(root) {
    root.innerHTML = `
      <h1>Live Assistant</h1>
      <div id="assistant-controls">
        <label for="assistant-input">Question</label>
        <input id="assistant-input" type="text" aria-label="Question" disabled>
        <button id="ask-btn" type="button" disabled>Send Question</button>
      </div>
      <section aria-label="Assistant Output">
        <div id="stream-actions"></div>
        <div id="stream-output" role="status">Ready</div>
      </section>`;
    setTimeout(() => {
      const inp = document.getElementById("assistant-input");
      const btn = document.getElementById("ask-btn");
      if (inp) inp.disabled = false;
      if (btn) btn.disabled = false;
    }, 500);
    document.getElementById("ask-btn").addEventListener("click", async () => {
      const q = document.getElementById("assistant-input").value.trim();
      const resp = await fetch("/api/l2-ask", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: q }),
      });
      const data = await resp.json();
      const actions = document.getElementById("stream-actions");
      const out = document.getElementById("stream-output");
      actions.innerHTML = '<button id="stop-gen" type="button">Stop generating</button>';
      out.textContent = "Thinking...";
      const parts = ["Chunk 1: analyzing", "Chunk 2: cross-checking", "Chunk 3: verifying",
        "FINAL_ANSWER: " + data.answer];
      parts.forEach((chunk, i) => {
        setTimeout(() => {
          out.textContent = parts.slice(0, i + 1).join(" | ");
          if (i === parts.length - 1) actions.innerHTML = "";
        }, (i + 1) * 225);
      });
    });
  }

  let hydrationTimer = null;

  function wireHome(root) {
    const sortBtn = root.querySelector("#sort-recent");
    if (sortBtn) sortBtn.addEventListener("click", () => {
      history.replaceState({}, "", location.pathname + "?sort=recent");
    });
    const openBtn = root.querySelector("#open-assistant");
    if (openBtn) openBtn.addEventListener("click", () => {
      if (hydrationTimer !== null) {
        clearTimeout(hydrationTimer);
        hydrationTimer = null;
      }
      history.pushState({}, "", "/l2-spa/assistant");
      renderAssistant(document.getElementById("spa-root"));
    });
  }

  if (location.pathname.endsWith("/assistant")) {
    const root = document.getElementById("spa-root");
    root.dataset.hydrated = "true";
    renderAssistant(root);
  } else {
    wireHome(document.getElementById("spa-root"));
    // Simulate React hydration replacing the main container 120ms after DOMContentLoaded,
    // unless the user has already navigated to /l2-spa/assistant.
    hydrationTimer = setTimeout(() => {
      hydrationTimer = null;
      if (location.pathname.endsWith("/assistant")) return;
      const oldRoot = document.getElementById("spa-root");
      const fresh = oldRoot.cloneNode(true);
      fresh.dataset.hydrated = "true";
      oldRoot.replaceWith(fresh);
      wireHome(fresh);
    }, 120);
  }
})();
</script>
</body></html>
"""


def _render_l3_html() -> str:
    products_json = json.dumps(catalog_products(), ensure_ascii=False)
    spec_rows_html = []
    for i in range(1, L3_SPEC_ROWS + 1):
        sku, spec_val = expected_l3_sku(i)
        spec_rows_html.append(
            f'<tr class="spec-row"><td class="sku">{sku}</td>'
            f'<td class="spec-val">{spec_val}</td>'
            f'<td class="metric">{60 + (i % 4) * 30}Hz</td>'
            f'<td><a class="spec-link" href="/l3-catalog#sku-{i:03d}">Spec Sheet</a></td></tr>'
        )
    table_body = "\n".join(spec_rows_html)
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><title>L3 Dense Catalog &amp; Query</title>
<style>
  body {{ font-family: system-ui, sans-serif; margin: 0; padding: 16px 24px; }}
  .filters {{ display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 16px; }}
  .card {{ border: 1px solid #cbd5e1; padding: 10px; margin: 6px 0; display: flex; gap: 12px; align-items: center; }}
  table {{ border-collapse: collapse; width: 100%; margin-top: 20px; }}
  td, th {{ border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }}
</style>
</head>
<body>
<main>
  <h1>Hardware Catalog</h1>
  <div id="cart-status" role="status">Cart: 0 items</div>
  <section class="filters" aria-label="Catalog Filters">
    <label>Keyword <input id="q" type="text" aria-label="Keyword"></label>
    <label>Category <select id="cat" aria-label="Category">
      <option value="All">All</option>
      <option value="Laptops">Laptops</option>
      <option value="Audio">Audio</option>
      <option value="Monitors">Monitors</option>
      <option value="Storage">Storage</option>
    </select></label>
    <label>Sort By <select id="sort" aria-label="Sort By">
      <option value="featured">Featured</option>
      <option value="price-asc">Price: Low to High</option>
      <option value="price-desc">Price: High to Low</option>
    </select></label>
    <label><input id="in-stock" type="checkbox" aria-label="In Stock Only"> In Stock Only</label>
    <button id="apply-filters" type="button">Apply Filters</button>
  </section>
  <section id="catalog-list" role="list" aria-label="Products"></section>
  <section id="lazy-section" aria-label="Lazy Feed">
    <h2>More Recommendations</h2>
    <ul id="lazy-feed"></ul>
  </section>
  <section aria-label="Specification Table">
    <h2>Specification Comparison</h2>
    <table id="spec-table"><thead><tr><th>SKU</th><th>Memory</th><th>Refresh</th><th>Link</th></tr></thead>
    <tbody>{table_body}</tbody></table>
  </section>
  <footer><button id="checkout-btn" type="button">Checkout</button></footer>
</main>
<script>
(() => {{
  const ALL = {products_json};
  let cartCount = 0;
  function renderProducts() {{
    const q = document.getElementById("q").value.trim().toLowerCase();
    const cat = document.getElementById("cat").value;
    const sort = document.getElementById("sort").value;
    const stockOnly = document.getElementById("in-stock").checked;
    let list = ALL.filter(p => (cat === "All" || p.category === cat)
      && (!q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
      && (!stockOnly || p.in_stock));
    if (sort === "price-asc") list.sort((a, b) => a.price - b.price || a.id.localeCompare(b.id));
    if (sort === "price-desc") list.sort((a, b) => b.price - a.price || a.id.localeCompare(b.id));
    const host = document.getElementById("catalog-list");
    const frag = document.createDocumentFragment();
    for (const item of list) {{
      const card = document.createElement("article");
      card.className = "card";
      card.setAttribute("role", "listitem");
      card.setAttribute("aria-label", item.name + " — $" + item.price);
      card.dataset.productId = item.id;
      card.innerHTML = '<h3>' + item.name + '</h3><span class="price">$' + item.price + '</span>'
        + '<button type="button" class="details-btn">Details</button>'
        + '<button type="button" class="cart-btn">Add to Cart</button>';
      card.querySelector(".cart-btn").addEventListener("click", async () => {{
        const resp = await fetch("/api/l3-cart", {{
          method: "POST", headers: {{ "Content-Type": "application/json" }}, body: JSON.stringify(item),
        }});
        if (resp.ok) {{
          cartCount += 1;
          document.getElementById("cart-status").textContent = "Cart: " + cartCount + " items (last: " + item.id + ")";
        }}
      }});
      frag.appendChild(card);
    }}
    host.replaceChildren(frag);
  }}
  document.getElementById("apply-filters").addEventListener("click", () => {{
    const params = new URLSearchParams({{
      cat: document.getElementById("cat").value, sort: document.getElementById("sort").value,
    }});
    history.replaceState({{}}, "", "/l3-catalog?" + params.toString());
    renderProducts();
  }});
  renderProducts();

  let lazyCount = 0;
  function appendLazy(n) {{
    const ul = document.getElementById("lazy-feed");
    for (let i = 0; i < n && lazyCount < 60; i++) {{
      lazyCount += 1;
      const li = document.createElement("li");
      li.dataset.lazyIndex = String(lazyCount);
      li.innerHTML = '<span>Lazy Item #' + lazyCount + '</span> <button type="button">Inspect</button>';
      ul.appendChild(li);
    }}
  }}
  appendLazy(20);
  window.addEventListener("scroll", () => {{
    if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 200 && lazyCount < 60) {{
      setTimeout(() => appendLazy(20), 60);
    }}
  }});
}})();
</script>
</body></html>
"""


def _render_l4_html() -> str:
    fast_imgs = "".join(f'<img src="/assets/fast/{i}.svg" width="12" height="12" alt="">' for i in range(20))
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><title>L4 Slow Asset &amp; Lifecycle</title>
<style>
  body {{ font-family: system-ui, sans-serif; margin: 0; padding: 16px 24px; }}
  .l4-top {{ height: 140px; overflow: hidden; }}
  #score-canvas {{ position: fixed; left: 24px; top: 160px; width: 240px; height: 120px;
    border: 1px solid #334155; cursor: crosshair; }}
  .l4-bottom {{ margin-top: 150px; }}
</style>
</head>
<body>
<main>
  <div class="l4-top">
    <h1>Asset &amp; Lifecycle Probe</h1>
    <p id="verify-code">Verification Code: <strong>{L4_VERIFY_CODE}</strong></p>
    <p>
      <a id="open-popup" href="/l4-popup" target="_blank" rel="noopener">Open Verification Popup</a> |
      <a id="bad-redirect" href="/l4-redirect-private">Blocked Private Redirect</a>
    </p>
  </div>
  <canvas id="score-canvas" width="240" height="120" aria-label="Scoreboard Canvas"></canvas>
  <div class="l4-bottom">
    <div id="canvas-status" role="status">No canvas click yet</div>
    <div aria-label="Static Assets">
      <img src="/assets/slow.png" width="16" height="16" alt="slow">
      {fast_imgs}
    </div>
  </div>
</main>
<script>
(() => {{
  const c = document.getElementById("score-canvas");
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f1f5f9"; ctx.fillRect(0, 0, 240, 120);
  ctx.fillStyle = "#2563eb"; ctx.fillRect(70, 35, 100, 50);
  ctx.fillStyle = "#fff"; ctx.font = "14px sans-serif"; ctx.fillText("HIT TARGET", 82, 65);
  c.addEventListener("click", async (ev) => {{
    const rect = c.getBoundingClientRect();
    const x = Math.round(ev.clientX - rect.left);
    const y = Math.round(ev.clientY - rect.top);
    const hit = x >= 70 && x <= 170 && y >= 35 && y <= 85;
    await fetch("/api/l4-canvas-click", {{
      method: "POST", headers: {{ "Content-Type": "application/json" }}, body: JSON.stringify({{ x, y, hit }}),
    }});
    document.getElementById("canvas-status").textContent = hit ? "Canvas Hit!" : "Canvas Miss (" + x + "," + y + ")";
  }});
}})();
</script>
</body></html>
"""


_L4_POPUP_HTML = """<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>L4 Verification Popup</title></head>
<body>
<main>
  <h1>Verification Popup</h1>
  <label for="code-input">Verification Code</label>
  <input id="code-input" type="text" aria-label="Verification Code">
  <button id="verify-submit" type="button">Submit Code</button>
  <div id="verify-result" role="status"></div>
</main>
<script>
document.getElementById("verify-submit").addEventListener("click", async () => {
  const code = document.getElementById("code-input").value.trim();
  const resp = await fetch("/api/l4-verify", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
  });
  const data = await resp.json();
  document.getElementById("verify-result").textContent = data.valid ? "Verified: " + code : "Invalid code";
});
</script>
</body></html>
"""

_TINY_SVG = b'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="#22c55e"/></svg>'
_TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class _TestbedHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], state: TestbedState, slow_seconds: float) -> None:
        self.state = state
        self.slow_seconds = slow_seconds
        self.stop_event = threading.Event()
        self.slow_started = threading.Event()
        self.slow_exited = threading.Event()
        self.l3_html = _render_l3_html().encode("utf-8")
        self.l4_html = _render_l4_html().encode("utf-8")
        super().__init__(address, _Handler)


class _Handler(BaseHTTPRequestHandler):
    def _tb(self) -> _TestbedHTTPServer:
        if not isinstance(self.server, _TestbedHTTPServer):
            raise TypeError("Handler must be attached to _TestbedHTTPServer.")
        return self.server

    def log_message(self, format: str, *args: object) -> None:
        return

    def _send(self, body: bytes, content_type: str, status: int = HTTPStatus.OK) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        try:
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            # Navigation and browser teardown routinely cancel pending asset requests.
            self.close_connection = True

    def _send_json(self, payload: dict[str, Any], status: int = HTTPStatus.OK) -> None:
        self._send(json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", status)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}

    def do_GET(self) -> None:
        tb_srv = self._tb()
        parsed = urlsplit(self.path)
        path = parsed.path
        if path in {"/", "/l1-form"}:
            self._send(_L1_HTML.encode("utf-8"), "text/html; charset=utf-8")
        elif path in {"/l2-spa", "/l2-spa/assistant"}:
            self._send(_L2_HTML.encode("utf-8"), "text/html; charset=utf-8")
        elif path == "/l3-catalog":
            self._send(tb_srv.l3_html, "text/html; charset=utf-8")
        elif path == "/l4-slow-asset":
            self._send(tb_srv.l4_html, "text/html; charset=utf-8")
        elif path == "/l4-popup":
            self._send(_L4_POPUP_HTML.encode("utf-8"), "text/html; charset=utf-8")
        elif path == "/l4-redirect-private":
            self.send_response(HTTPStatus.FOUND)
            self.send_header("Location", "http://127.0.0.1:9/blocked-target")
            self.end_headers()
        elif path == "/assets/slow.png":
            tb_srv.slow_started.set()
            try:
                if tb_srv.stop_event.wait(tb_srv.slow_seconds):
                    self.close_connection = True
                    return
                self._send(_TINY_PNG, "image/png")
            finally:
                tb_srv.slow_exited.set()
        elif path.startswith("/assets/fast/") and path.endswith(".svg"):
            with tb_srv.state.lock:
                tb_srv.state.asset_requests += 1
            self._send(_TINY_SVG, "image/svg+xml")
        elif path == "/api/state":
            self._send_json(tb_srv.state.snapshot())
        else:
            self._send(b"Not found", "text/plain; charset=utf-8", HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:
        parsed = urlsplit(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        state = self._tb().state
        if path == "/api/reset":
            self._read_json()
            state.reset()
            self._send_json({"ok": True})
        elif path == "/api/l1-submit":
            payload = self._read_json()
            if query.get("mode", ["normal"])[0] == "drop":
                with state.lock:
                    state.l1_drop_submissions.append(payload)
                # Send a truncated HTTP response then close so clients observe a mid-response transport drop
                # (Chromium's HTTP stack auto-retries 0-byte pre-header closes, not mid-response drops).
                with contextlib.suppress(OSError):
                    self.wfile.write(
                        b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{"receipt":'
                    )
                    self.wfile.flush()
                self.close_connection = True
                self.connection.close()
                return
            with state.lock:
                receipt = f"REC-{len(state.l1_submissions) + 1:03d}"
                state.l1_submissions.append({"receipt": receipt, **payload})
                count = len(state.l1_submissions)
            self._send_json({"receipt": receipt, "count": count})
        elif path == "/api/l2-ask":
            payload = self._read_json()
            question = str(payload.get("question") or "")
            answer = expected_l2_answer(question)
            with state.lock:
                state.l2_submissions.append({"question": question, "answer": answer})
            self._send_json({"answer": answer})
        elif path == "/api/l3-cart":
            payload = self._read_json()
            with state.lock:
                state.l3_cart.append(payload)
                count = len(state.l3_cart)
            self._send_json({"ok": True, "count": count})
        elif path == "/api/l4-verify":
            payload = self._read_json()
            code = str(payload.get("code") or "")
            valid = code == L4_VERIFY_CODE
            with state.lock:
                state.l4_verifications.append({"code": code, "valid": valid})
            self._send_json({"valid": valid})
        elif path == "/api/l4-canvas-click":
            payload = self._read_json()
            with state.lock:
                state.l4_canvas_clicks.append(payload)
            self._send_json({"ok": True})
        else:
            self._send(b"Not found", "text/plain; charset=utf-8", HTTPStatus.NOT_FOUND)


class TestbedServer:
    """In-process context manager wrapping the threaded L1–L4 HTTP testbed."""

    def __init__(self, host: str = "127.0.0.1", port: int = 0, *, slow_seconds: float = L4_SLOW_ASSET_SECONDS) -> None:
        self.state = TestbedState()
        self._httpd = _TestbedHTTPServer((host, port), self.state, slow_seconds)
        self._thread = threading.Thread(target=self._httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)

    @property
    def origin(self) -> str:
        host, port = self._httpd.server_address[:2]
        return f"http://{host}:{port}"

    @property
    def slow_started(self) -> threading.Event:
        return self._httpd.slow_started

    @property
    def slow_exited(self) -> threading.Event:
        return self._httpd.slow_exited

    def url(self, path: str) -> str:
        return f"{self.origin}/{path.lstrip('/')}"

    def start(self) -> Self:
        self._thread.start()
        return self

    def stop(self) -> None:
        self._httpd.stop_event.set()
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5.0)

    def __enter__(self) -> Self:
        return self.start()

    def __exit__(self, *_exc: object) -> None:
        self.stop()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the browser-use v2 local L1-L4 HTTP testbed.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--slow-seconds", type=float, default=L4_SLOW_ASSET_SECONDS)
    args = parser.parse_args(argv)
    with TestbedServer(args.host, args.port, slow_seconds=args.slow_seconds) as tb:
        print(f"Browser-use v2 testbed listening on {tb.origin}", flush=True)
        print("Routes: /l1-form  /l2-spa  /l3-catalog  /l4-slow-asset  /l4-popup  /api/state", flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
