/* Sessions on the cloud computer: the work ledger and the replay.
 *
 * The computer records every session — an agent ask from the chat side,
 * a terminal session from the code side, and a browser session (whose
 * record carries the screens it saw, rendered here as images) — into
 * one backend store
 * (POST /v1/sessions for the unified list, POST /v1/sessions/get for one
 * session's full record). This section is the phone's view of that store:
 * sessions grouped the way the owner thinks about them (running first,
 * then done), and a replay that renders the recorded events from the top —
 * the same record whichever door the session was opened through.
 *
 * A session still open opens as the watch: the terminal relay flushes a
 * running session's record to the store as it works (about once a minute
 * while output flows), so the watch tails that same record — polling
 * /v1/sessions/get and re-rendering as events land — until the session
 * closes, when the view becomes the finished record. One-shot agent runs
 * are recorded whole, only when they finish, so there is nothing in the
 * store to tail while one runs; they arrive here as finished records.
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
      '<p class="mirror-ledger-foot">Every session is recorded on the computer — chat asks and terminal work in one ledger. A running session opens as a live watch on that record; a finished one replays from the top. Saved key values are redacted out of the record before it is stored.</p>',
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
    const kind = s.kind === "terminal" ? "Terminal" : s.kind === "browser" ? "Browser" : "Agent";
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
    status.textContent = running.length ? `${running.length} running · ${done.length} done. Tap a running session to watch the computer work.` : `${done.length} recorded session${done.length === 1 ? "" : "s"}.`;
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

  /* The session view, and the watch. One view for both states of a
     session: finished, it is the replay; still open, it is the watch —
     the computer's screen for that session, tailed from the same record
     the replay reads. The watch polls /v1/sessions/get (the record a
     running terminal session's relay flushes as it works) and re-renders
     as events land; when the session closes, the watch settles into the
     finished record. Model-agnostic by construction: it renders the
     chamber session, whichever model drives the agent inside it. */
  let watchTimers = [];
  let watchEpoch = 0;
  function stopWatch() {
    watchEpoch += 1;
    watchTimers.forEach((t) => clearInterval(t));
    watchTimers = [];
  }

  function chipFor(s) {
    if (s.status === "open") return '<span class="mirror-ledger-pill is-live"><span class="mirror-watch-dot" aria-hidden="true"></span>Live</span>';
    if (s.status === "error") return '<span class="mirror-ledger-pill is-error">Error</span>';
    const label = s.status === "done" ? "Done" : (s.status || "Done");
    return `<span class="mirror-ledger-pill">${esc(label)}${typeof s.exit === "number" ? ` · exit ${s.exit}` : ""}</span>`;
  }

  function renderBody(s) {
    const events = Array.isArray(s.events) ? s.events : [];
    const used = receipts(events);
    const receiptsHtml = used.length
      ? `<div class="mirror-ledger-receipts">${used.map((n) => `<p class="mirror-ledger-receipt">Used your key · <code>${esc(n)}</code></p>`).join("")}</div>`
      : "";
    let body;
    if (s.kind === "terminal") {
      const text = events.filter((e) => e.dir === "out" || e.dir === "err").map((e) => stripAnsi(e.data)).join("");
      body = `<p class="mirror-ledger-replay-label">Recorded output, from the top</p><pre class="mirror-ledger-pre" data-watch-pre>${esc(text.trim() || "(no output recorded)")}</pre>`;
    } else {
      body = events.map((e) => {
        if (e && e.type === "screenshot" && typeof e.image_base64 === "string" && /^[A-Za-z0-9+/=]+$/.test(e.image_base64)) {
          return `<p class="mirror-ledger-replay-label">Screen · ${esc(when(e.at || e.ts))}</p><img class="mirror-ledger-shot" alt="Screen recorded by this session" src="data:image/jpeg;base64,${e.image_base64}">`;
        }
        const label = e.dir === "in" ? "Asked" : e.dir === "err" ? "Error output" : "Output";
        const data = String(e.data || "").trim();
        if (!data && e.dir === "err") return "";
        return `<p class="mirror-ledger-replay-label">${esc(label)} · ${esc(when(e.at))}</p><pre class="mirror-ledger-pre">${esc(data || "(no output)")}</pre>`;
      }).join("");
    }
    return `${s.truncated ? '<p class="mirror-ledger-status">The oldest part of this record was trimmed to fit the store; what follows is what the computer kept.</p>' : ""}${receiptsHtml}${body}`;
  }

  async function replay(el, id) {
    stopWatch();
    const epoch = watchEpoch;
    const box = el.querySelector("[data-ledger-replay]");
    box.innerHTML = '<p class="mirror-ledger-status">Loading the record\u2026</p>';
    const fetchSession = async () => {
      try {
        const r = await transport().machine("/v1/sessions/get", { id });
        return r && !r.error && r.data ? r.data.session : null;
      } catch { return null; }
    };
    const s = await fetchSession();
    if (epoch !== watchEpoch) return;
    if (!s) {
      box.innerHTML = '<p class="mirror-ledger-status">That session\u2019s record did not come back.</p>';
      return;
    }
    const live = s.status === "open";
    box.innerHTML = `<div class="mirror-ledger-replay-box">
      <div class="mirror-ledger-replay-head"><b>${esc(s.name || s.id)}</b>
      <button type="button" class="mirror-icon" data-ledger-close>Close</button></div>
      <div class="mirror-ledger-watchbar">${chipFor(s)}${live ? '<span class="mirror-ledger-elapsed" data-watch-elapsed></span><button type="button" class="mirror-icon" data-watch-stop>Stop watching</button>' : ""}</div>
      ${live ? '<p class="mirror-ledger-watch-note" data-watch-note>Watching the computer\u2019s session record — new work appears as the computer writes it, about once a minute while output flows.</p>' : ""}
      <div data-watch-body>${renderBody(s)}</div></div>`;
    box.querySelector("[data-ledger-close]").addEventListener("click", () => { stopWatch(); box.innerHTML = ""; });
    box.scrollIntoView({ block: "nearest", behavior: "smooth" });
    if (!live) return;

    const stopBtn = box.querySelector("[data-watch-stop]");
    if (stopBtn) stopBtn.addEventListener("click", () => {
      stopWatch();
      const note = box.querySelector("[data-watch-note]");
      if (note) note.textContent = "Watch stopped — this is the record as it stands. Reopen the session to watch again.";
      stopBtn.remove();
    });
    const elapsedEl = box.querySelector("[data-watch-elapsed]");
    const tickElapsed = () => {
      if (elapsedEl && s.startedAt) elapsedEl.textContent = `running ${dur(s.startedAt, new Date().toISOString())}`;
    };
    tickElapsed();
    watchTimers.push(setInterval(() => { if (epoch === watchEpoch) tickElapsed(); }, 1000));

    let seen = Array.isArray(s.events) ? s.events.length : 0;
    let failures = 0;
    watchTimers.push(setInterval(async () => {
      if (epoch !== watchEpoch) return;
      const next = await fetchSession();
      if (epoch !== watchEpoch) return;
      if (!next) {
        failures += 1;
        if (failures >= 3) {
          stopWatch();
          const note = box.querySelector("[data-watch-note]");
          if (note) note.textContent = "The watch paused — the computer did not answer. Reopen the session to watch again.";
        }
        return;
      }
      failures = 0;
      const count = Array.isArray(next.events) ? next.events.length : 0;
      if (count !== seen || next.status !== "open") {
        seen = count;
        const pre = box.querySelector("[data-watch-pre]");
        const nearBottom = !pre || (pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48);
        const bodyEl = box.querySelector("[data-watch-body]");
        if (bodyEl) bodyEl.innerHTML = renderBody(next);
        const preNow = box.querySelector("[data-watch-pre]");
        if (preNow && nearBottom) preNow.scrollTop = preNow.scrollHeight;
      }
      if (next.status !== "open") {
        stopWatch();
        const bar = box.querySelector(".mirror-ledger-watchbar");
        if (bar) bar.innerHTML = chipFor(next);
        const note = box.querySelector("[data-watch-note]");
        if (note) note.textContent = "The session finished — this is its full record, and it replays from the top.";
      }
    }, 10000));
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
