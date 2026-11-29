/* Sessions on the cloud computer: the work ledger and the replay.
 *
 * The computer records every session — an agent ask from the chat side and
 * a terminal session from the code side — into one backend store
 * (POST /v1/sessions for the unified list, POST /v1/sessions/get for one
 * session's full record). This section is the phone's view of that store:
 * sessions grouped the way the owner thinks about them (running first,
 * then done), and a replay that renders the recorded events from the top —
 * the same record whichever door the session was opened through.
 *
 * The backend records no "waiting on approval" session state, so the
 * ledger shows the two groups its data honestly supports — Running and
 * Done — and says nothing it cannot back. A group for waiting sessions
 * belongs here the day the backend grows that state.
 *
 * Shape follows agents.js: one self-contained file, drawn only when the
 * paired machine is the cloud computer, mounted into the mirror's hosts
 * view under the Agents card, styles in phone-mirror.css under the
 * .mirror-ledger names. The machine token never leaves the bridge; calls
 * go through window.croweMirrorTransport.machine, allowlisted to these
 * routes, and the computer redacts saved key values out of every record
 * before it is stored — a replay can show that a key was used, never the
 * key.
 */
(() => {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const transport = () => window.croweMirrorTransport;

  // Terminal records are raw PTY bytes; strip the escape sequences so the
  // replay reads as the text the person saw, not the codes that drew it.
  const stripAnsi = (s) => String(s ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z@~]/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");

  const when = (iso) => {
    const d = new Date(iso || "");
    return isNaN(d) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };
  const dur = (a, b) => {
    const ms = (new Date(b || "") - new Date(a || ""));
    if (!isFinite(ms) || ms < 0) return "";
    const s = Math.round(ms / 1000);
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "m " + (s % 60) + "s";
    return Math.floor(m / 60) + "h " + (m % 60) + "m";
  };

  function section() {
    const el = document.createElement("section");
    el.className = "mirror-ledger";
    el.dataset.sessions = "";
    el.innerHTML = [
      '<div class="mirror-ledger-head"><div><p class="mirror-eyebrow">On your cloud computer</p><h2 class="mirror-ledger-title">Sessions</h2></div>',
      '<button type="button" class="mirror-icon" data-ledger-refresh aria-label="Refresh sessions">Refresh</button></div>',
      '<p class="mirror-ledger-status" data-ledger-status role="status" aria-live="polite">Reading the computer\u2019s session record\u2026</p>',
      '<div data-ledger-groups></div>',
      '<div data-ledger-replay></div>',
      '<p class="mirror-ledger-foot">Every session is recorded on the computer — chat asks and terminal work in one ledger — and replays from the top. Saved key values are redacted out of the record before it is stored.</p>',
    ].join("");
    el.querySelector("[data-ledger-refresh]").addEventListener("click", () => load(el));
    return el;
  }

  const stateOf = (s) => (s.status === "open" ? "running" : "done");
  const chipOf = (s) => s.status === "open"
    ? '<span class="mirror-ledger-pill is-live">Running</span>'
    : s.status === "error"
      ? '<span class="mirror-ledger-pill is-error">Error</span>'
      : `<span class="mirror-ledger-pill">Done${typeof s.exit === "number" ? ` · exit ${s.exit}` : ""}</span>`;

  function row(s) {
    const kind = s.kind === "terminal" ? "Terminal" : "Agent";
    const meta = [
      when(s.startedAt),
      s.status === "open" ? "still open" : dur(s.startedAt, s.endedAt),
      `${s.events || 0} events`,
    ].filter(Boolean).join(" · ");
    return `<button type="button" class="mirror-ledger-row" data-ledger-open="${esc(s.id)}">
      <span class="mirror-ledger-row-main"><b>${esc(s.name || s.id)}</b><span>${esc(kind)} · ${esc(meta)}</span></span>${chipOf(s)}
    </button>`;
  }

  async function load(el) {
    const status = el.querySelector("[data-ledger-status]");
    const groups = el.querySelector("[data-ledger-groups]");
    const t = transport();
    if (!t || typeof t.machine !== "function") { status.textContent = "This build cannot reach the session store yet."; return; }
    status.textContent = "Reading the computer\u2019s session record\u2026";
    let r;
    try { r = await t.machine("/v1/sessions", { limit: 30 }); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || !Array.isArray(r.data.sessions)) {
      status.textContent = (r && r.error) || "The cloud computer did not answer. It wakes on the next request — try Refresh in a moment.";
      return;
    }
    const all = r.data.sessions;
    if (!all.length) {
      status.textContent = "No sessions recorded yet. Ask an agent or open a terminal and the work lands here.";
      groups.innerHTML = "";
      return;
    }
    const running = all.filter((s) => stateOf(s) === "running");
    const done = all.filter((s) => stateOf(s) === "done");
    status.textContent = running.length ? `${running.length} running · ${done.length} done.` : `${done.length} recorded session${done.length === 1 ? "" : "s"}.`;
    const group = (label, list) => list.length
      ? `<p class="mirror-ledger-group">${esc(label)}</p><div class="mirror-ledger-list">${list.map(row).join("")}</div>` : "";
    groups.innerHTML = group("Running", running) + group("Done", done);
    groups.querySelectorAll("[data-ledger-open]").forEach((btn) =>
      btn.addEventListener("click", () => replay(el, btn.dataset.ledgerOpen)));
  }

  /* Key-use receipts: an application fill records its prompt in the
     session, and secret fields appear there only as $ENV_NAME references
     (the value itself is injected, never written). Those references are
     the honest receipt: the key was used, its value nowhere in sight. */
  function receipts(events) {
    const names = [];
    for (const e of events || []) {
      if (!e || e.dir !== "in") continue;
      for (const m of String(e.data || "").matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
        if (!names.includes(m[1])) names.push(m[1]);
      }
    }
    return names;
  }

  async function replay(el, id) {
    const box = el.querySelector("[data-ledger-replay]");
    box.innerHTML = '<p class="mirror-ledger-status">Loading the record\u2026</p>';
    let r;
    try { r = await transport().machine("/v1/sessions/get", { id }); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || !r.data.session) {
      box.innerHTML = `<p class="mirror-ledger-status">${esc((r && r.error) || "That session\u2019s record did not come back.")}</p>`;
      return;
    }
    const s = r.data.session;
    const events = Array.isArray(s.events) ? s.events : [];
    const used = receipts(events);
    const receiptsHtml = used.length
      ? `<div class="mirror-ledger-receipts">${used.map((n) => `<p class="mirror-ledger-receipt">Used your key · <code>${esc(n)}</code></p>`).join("")}</div>`
      : "";
    let body;
    if (s.kind === "terminal") {
      const text = events.filter((e) => e.dir === "out" || e.dir === "err").map((e) => stripAnsi(e.data)).join("");
      body = `<p class="mirror-ledger-replay-label">Recorded output, from the top</p><pre class="mirror-ledger-pre">${esc(text.trim() || "(no output recorded)")}</pre>`;
    } else {
      body = events.map((e) => {
        const label = e.dir === "in" ? "Asked" : e.dir === "err" ? "Error output" : "Output";
        const data = String(e.data || "").trim();
        if (!data && e.dir === "err") return "";
        return `<p class="mirror-ledger-replay-label">${esc(label)} · ${esc(when(e.at))}</p><pre class="mirror-ledger-pre">${esc(data || "(no output)")}</pre>`;
      }).join("");
    }
    box.innerHTML = `<div class="mirror-ledger-replay-box">
      <div class="mirror-ledger-replay-head"><b>${esc(s.name || s.id)}</b>
      <button type="button" class="mirror-icon" data-ledger-close>Close</button></div>
      ${s.truncated ? '<p class="mirror-ledger-status">The oldest part of this record was trimmed to fit the store; what follows is what the computer kept.</p>' : ""}
      ${receiptsHtml}${body}</div>`;
    box.querySelector("[data-ledger-close]").addEventListener("click", () => { box.innerHTML = ""; });
    box.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  /* Mount under the Agents card in the hosts view, once per mount, cloud
     pairings only — the same mounting bargain as agents.js. */
  function tryMount() {
    const t = transport();
    if (!t || typeof t.cloud !== "function" || !t.cloud()) return;
    const hosts = document.querySelector(".phone-mirror [data-hosts]");
    if (!hosts || hosts.querySelector("[data-sessions]")) return;
    const agents = hosts.querySelector("[data-agents]");
    const hostCard = hosts.querySelector("[data-host-card]");
    if (!hostCard) return;
    const el = section();
    if (agents) agents.after(el); else hostCard.after(el);
    load(el);
  }
  const mo = new MutationObserver(() => { tryMount(); });
  if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true });
  tryMount();
})();
