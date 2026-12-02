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
 * closes, when the view becomes the finished record. Agent runs are
 * working sessions now: they execute detached on the computer and their
 * steps land in the record as they happen, so an agent session watches
 * exactly the way a terminal one does.
 *
 * Agent sessions carry a state the terminal ones do not: running,
 * waiting (the agent asked a question and is paused for the answer),
 * done, failed, stopped. The ledger groups Waiting on you first, then
 * Running, then Done. The session view answers a waiting question,
 * continues a finished agent session with a follow-up ask, and can stop
 * a running one — all through the same run route, naming the session;
 * the computer resolves which agent the session belongs to.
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
      '<p class="mirror-ledger-foot">Every session is recorded on the computer — chat asks and terminal work in one ledger. A running session opens as a live watch on that record; a finished agent session takes follow-ups in the same session. Saved key values are redacted out of the record before it is stored.</p>',
    ].join("");
    el.querySelector("[data-ledger-refresh]").addEventListener("click", () => load(el));
    // agents.js hands a just-started ask straight to its live watch.
    el.addEventListener("crowe:open-session", (e) => {
      load(el, true);
      if (e.detail && e.detail.id) replay(el, e.detail.id);
      else setTimeout(() => el.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
    });
    return el;
  }

  const stateOf = (s) => {
    if (s.state) return s.state; // running | waiting | done | failed | stopped (agent sessions)
    if (s.status === "open") return "running";
    if (s.status === "waiting") return "waiting";
    return "done";
  };
  const chipOf = (s) => {
    const st = stateOf(s);
    if (st === "running") return '<span class="mirror-ledger-pill is-live">Running</span>';
    if (st === "waiting") return '<span class="mirror-ledger-pill is-waiting">Waiting on you</span>';
    if (st === "stopped") return '<span class="mirror-ledger-pill">Stopped</span>';
    if (st === "failed" || s.status === "error") return '<span class="mirror-ledger-pill is-error">Error</span>';
    return `<span class="mirror-ledger-pill">Done${typeof s.exit === "number" ? ` · exit ${s.exit}` : ""}</span>`;
  };

  // The store records the agent's id ("claude"); the person knows it by name.
  const AGENT_NAMES = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode", aider: "Aider", crowe: "Crowe Logic", deepparallel: "DeepParallel", browser: "Browser agent" };
  const titleOf = (s) => {
    if (s.kind === "terminal") return s.name || s.id;
    const id = s.agent || s.name;
    return AGENT_NAMES[id] || window.__croweAgentNames?.[id] || s.name || s.id;
  };

  function row(s) {
    const kind = s.kind === "terminal" ? "Terminal" : (s.kind === "browser" || s.agent === "browser") ? "Browser" : "Agent";
    const st = stateOf(s);
    const meta = [
      when(s.startedAt),
      st === "waiting" ? "paused for your answer" : st === "running" ? "still open" : dur(s.startedAt, s.endedAt),
      `${s.events || 0} ${(s.events || 0) === 1 ? "event" : "events"}`,
    ].filter(Boolean).join(" · ");
    return `<button type="button" class="mirror-ledger-row" data-ledger-open="${esc(s.id)}">
      <span class="mirror-ledger-row-main"><b>${esc(titleOf(s))}</b><span>${esc(kind)} · ${esc(meta)}</span></span>${chipOf(s)}
    </button>`;
  }

  /* The store's list is a summary the computer updates only when a session's
     full record is read: a detached agent run that finished, failed, or
     stopped to ask a question still lists as running until someone opens
     it. So the ledger reads the full record of each in-flight agent session
     itself (a handful at most, well inside the computer's rate limit) and
     re-reads the list while anything is still in flight — otherwise a
     question would never surface under Waiting on you on its own. */
  let ledgerTimer = null;
  async function freshen(t, list) {
    const inflight = list.filter((s) => s.kind !== "terminal" && stateOf(s) === "running").slice(0, 4);
    if (!inflight.length) return list;
    const got = await Promise.all(inflight.map(async (s) => {
      try { const r = await t.machine("/v1/sessions/get", { id: s.id }); return r && !r.error && r.data && r.data.session; } catch { return null; }
    }));
    const byId = new Map();
    got.forEach((g) => { if (g && g.id) { const { events, ...rest } = g; byId.set(g.id, { ...rest, events: Array.isArray(events) ? events.length : events }); } });
    return list.map((s) => byId.get(s.id) || s);
  }

  async function load(el, quiet) {
    clearTimeout(ledgerTimer);
    const status = el.querySelector("[data-ledger-status]");
    const groups = el.querySelector("[data-ledger-groups]");
    const t = transport();
    if (!t || typeof t.machine !== "function") { status.textContent = "This build cannot reach the session store yet."; return; }
    if (!quiet) status.textContent = "Reading the computer\u2019s session record\u2026";
    let r;
    try { r = await t.machine("/v1/sessions", { limit: 30 }); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || !Array.isArray(r.data.sessions)) {
      status.textContent = (r && r.error) || "The cloud computer did not answer. It wakes on the next request — try Refresh in a moment.";
      return;
    }
    const all = await freshen(t, r.data.sessions);
    if (!all.length) {
      status.textContent = "No sessions recorded yet. Ask an agent or open a terminal and the work lands here.";
      groups.innerHTML = "";
      return;
    }
    const waiting = all.filter((s) => stateOf(s) === "waiting");
    const running = all.filter((s) => stateOf(s) === "running");
    const done = all.filter((s) => { const st = stateOf(s); return st !== "waiting" && st !== "running"; });
    const parts = [];
    if (waiting.length) parts.push(`${waiting.length} waiting on you`);
    if (running.length) parts.push(`${running.length} running`);
    parts.push(`${done.length} done`);
    status.textContent = parts.join(" · ") + (running.length || waiting.length ? ". Tap a session to open it — a running one watches live." : ".");
    const group = (label, list) => list.length
      ? `<p class="mirror-ledger-group">${esc(label)}</p><div class="mirror-ledger-list">${list.map(row).join("")}</div>` : "";
    groups.innerHTML = group("Waiting on you", waiting) + group("Running", running) + group("Done", done);
    groups.querySelectorAll("[data-ledger-open]").forEach((btn) =>
      btn.addEventListener("click", () => replay(el, btn.dataset.ledgerOpen)));
    window.dispatchEvent(new CustomEvent("crowe:sessions", { detail: { waiting: waiting.length, running: running.length } }));
    // Keep the list honest while work is in flight, but only while the
    // ledger is actually on screen — a hidden panel costs nothing.
    if (running.length) ledgerTimer = setTimeout(() => { if (el.isConnected && el.checkVisibility?.() !== false) load(el, true); else ledgerTimer = setTimeout(() => load(el, true), 15000); }, 15000);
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
    const st = stateOf(s);
    if (st === "running") return '<span class="mirror-ledger-pill is-live"><span class="mirror-watch-dot" aria-hidden="true"></span>Live</span>';
    if (st === "waiting") return '<span class="mirror-ledger-pill is-waiting">Waiting on you</span>';
    if (st === "stopped") return '<span class="mirror-ledger-pill">Stopped</span>';
    if (st === "failed" || s.status === "error") return '<span class="mirror-ledger-pill is-error">Error</span>';
    // Agent sessions carry their outcome in state; status is the older
    // terminal-era field and can still read "running" on a finished record.
    const label = st === "done" || s.status === "done" || !s.status ? "Done" : s.status;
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

  /* One render path for every state of a session: show() draws the
     record and arms the timers the state calls for — the elapsed ticker
     and the tail poll while running or waiting, nothing once settled.
     Actions (answer, follow-up, stop run) post, refetch, and show()
     again, so the view always reflects the computer's record. */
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
    const first = await fetchSession();
    if (epoch !== watchEpoch) return;
    if (!first) {
      box.innerHTML = '<p class="mirror-ledger-status">That session\u2019s record did not come back.</p>';
      return;
    }

    const agentLike = (x) => x.kind === "agent" || x.kind === "browser" || Boolean(x.agent);

    function draw(sess, noteText) {
      const st = stateOf(sess);
      const live = st === "running";
      const waiting = st === "waiting";
      const ask = agentLike(sess) && !live;
      box.innerHTML = `<div class="mirror-ledger-replay-box">
        <div class="mirror-ledger-replay-head"><b>${esc(titleOf(sess))}</b>
        <button type="button" class="mirror-icon" data-ledger-close>Close</button></div>
        <div class="mirror-ledger-watchbar">${chipFor(sess)}${live ? '<span class="mirror-ledger-elapsed" data-watch-elapsed></span>' : ""}${live && agentLike(sess) ? '<button type="button" class="mirror-icon" data-run-stop>Stop run</button>' : ""}${live || waiting ? '<button type="button" class="mirror-icon" data-watch-stop>Stop watching</button>' : ""}</div>
        ${live ? '<p class="mirror-ledger-watch-note" data-watch-note>Watching the computer\u2019s session record — new work appears as the computer writes it.</p>' : ""}
        ${waiting ? `<div class="mirror-ledger-question"><p class="mirror-ledger-replay-label">The agent is asking</p><p class="mirror-ledger-question-text">${esc(sess.question || "It needs your answer to continue.")}</p></div>` : ""}
        <div data-watch-body>${renderBody(sess)}</div>
        ${ask ? `<div class="mirror-ledger-ask">
          <label>${waiting ? "Your answer" : "Continue this session"}<textarea data-ask-text rows="3" spellcheck="false" autocorrect="off" autocapitalize="off" placeholder="${waiting ? "Answer, and the agent picks up where it stopped" : "Ask a follow-up — the agent continues this session"}"></textarea></label>
          <div class="mirror-ledger-ask-actions"><button type="button" class="mirror-ledger-send" data-ask-send>${waiting ? "Answer and continue" : "Send follow-up"}</button>
          <span class="mirror-ledger-note" data-ask-note role="status" aria-live="polite">${esc(noteText || "")}</span></div></div>` : ""}
        </div>`;
      box.querySelector("[data-ledger-close]").addEventListener("click", () => { stopWatch(); box.innerHTML = ""; });
      const stopWatchBtn = box.querySelector("[data-watch-stop]");
      if (stopWatchBtn) stopWatchBtn.addEventListener("click", () => {
        stopWatch();
        const note = box.querySelector("[data-watch-note]");
        if (note) note.textContent = "Watch stopped — this is the record as it stands. Reopen the session to watch again.";
        stopWatchBtn.remove();
      });
      const stopRunBtn = box.querySelector("[data-run-stop]");
      if (stopRunBtn) stopRunBtn.addEventListener("click", async () => {
        stopRunBtn.disabled = true;
        let r;
        try { r = await transport().machine("/v1/agents/stop", { session: id }); }
        catch (e) { r = { error: String(e && e.message || e) }; }
        const next = await fetchSession();
        if (epoch !== watchEpoch) return;
        if (next) show(next, r && r.error ? r.error : "");
      });
      const sendBtn = box.querySelector("[data-ask-send]");
      if (sendBtn) sendBtn.addEventListener("click", async () => {
        const ta = box.querySelector("[data-ask-text]");
        const note = box.querySelector("[data-ask-note]");
        const text = ta ? ta.value.trim() : "";
        if (!text) { if (note) note.textContent = waiting ? "Write the answer first." : "Write the follow-up first."; return; }
        sendBtn.disabled = true;
        if (note) note.textContent = "Sending\u2026";
        let r;
        try { r = await transport().machine("/v1/agents/run", { prompt: text, session: id, async: true }); }
        catch (e) { r = { error: String(e && e.message || e) }; }
        if (epoch !== watchEpoch) return;
        if (!r || r.error || !r.data) {
          sendBtn.disabled = false;
          if (note) note.textContent = (r && r.error) || "That did not go through.";
          return;
        }
        const next = await fetchSession();
        if (epoch !== watchEpoch) return;
        if (next) show(next);
      });
      const elapsedEl = box.querySelector("[data-watch-elapsed]");
      if (elapsedEl && sess.startedAt) {
        const tick = () => { elapsedEl.textContent = `running ${dur(sess.startedAt, new Date().toISOString())}`; };
        tick();
        watchTimers.push(setInterval(() => { if (epoch === watchEpoch) tick(); }, 1000));
      }
    }

    function show(sess, noteText) {
      watchTimers.forEach((t) => clearInterval(t));
      watchTimers = [];
      draw(sess, noteText);
      const st = stateOf(sess);
      if (st !== "running" && st !== "waiting") return;
      let seen = Array.isArray(sess.events) ? sess.events.length : 0;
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
        if (stateOf(next) !== st) { show(next); return; }
        const count = Array.isArray(next.events) ? next.events.length : 0;
        if (count !== seen) {
          seen = count;
          const pre = box.querySelector("[data-watch-pre]");
          const nearBottom = !pre || (pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48);
          const bodyEl = box.querySelector("[data-watch-body]");
          if (bodyEl) bodyEl.innerHTML = renderBody(next);
          const preNow = box.querySelector("[data-watch-pre]");
          if (preNow && nearBottom) preNow.scrollTop = preNow.scrollHeight;
        }
      }, 4000));
    }

    show(first);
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
