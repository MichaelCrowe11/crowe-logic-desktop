/* Agents on the cloud computer: the coworker surface for the phone.
 *
 * The cloud computer (crowe-computer) presents its installed CLI toolbelt as
 * named agents — Crowe Logic, DeepParallel, Claude Code, Codex, Gemini CLI,
 * OpenCode, Aider — through POST /v1/agents (registry + live install status)
 * and POST /v1/agents/run (an ask through the agent's headless form,
 * started as a detached working session).
 * Interactive agents (Crowe Logic, DeepParallel) are opened in a terminal
 * instead; this card says so and names the command.
 *
 * Shape follows connectors.js: one self-contained file, no bridge changes
 * beyond the transport's allowlisted machine() hook, drawn only when the
 * paired machine is the cloud computer. It mounts into the phone mirror's
 * hosts view, under the host card, and styles live in phone-mirror.css
 * under the .mirror-agents names, on the terminal's own brand tokens.
 *
 * Security shape: the machine token never leaves the bridge. Calls go
 * through window.croweMirrorTransport.machine, which is allowlisted to the
 * computer's control routes; the computer checks the token and the plan,
 * rate-limits, and writes every ask to the account's audit list. Asks
 * start as working sessions: the card hands the ask off and the session
 * record in the Sessions section below carries the work — its output as
 * it lands, its questions when it needs a decision, and its failures,
 * including a refused key.
 */
(() => {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const transport = () => window.croweMirrorTransport;
  let mountedFor = null;

  function section() {
    const el = document.createElement("section");
    el.className = "mirror-agents";
    el.dataset.agents = "";
    el.innerHTML = [
      '<div class="mirror-agents-head"><div><p class="mirror-eyebrow">On your cloud computer</p><h2 class="mirror-agents-title">Agents</h2></div>',
      '<button type="button" class="mirror-icon" data-agents-refresh aria-label="Refresh agent status">Refresh</button></div>',
      '<p class="mirror-agents-status" data-agents-status role="status" aria-live="polite">Checking who is on the computer…</p>',
      '<div class="mirror-agents-list" data-agents-list></div>',
      '<p class="mirror-agents-foot">Asks run in ~/persist on your own computer and land in its audit list. An agent acts only with the provider key it finds in its environment.</p>',
    ].join("");
    el.querySelector("[data-agents-refresh]").addEventListener("click", () => load(el));
    return el;
  }

  async function load(el) {
    const status = el.querySelector("[data-agents-status]");
    const list = el.querySelector("[data-agents-list]");
    const t = transport();
    if (!t || typeof t.machine !== "function") { status.textContent = "This build cannot reach the agent layer yet."; return; }
    status.textContent = "Checking who is on the computer…";
    let r;
    try { r = await t.machine("/v1/agents", {}); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || !Array.isArray(r.data.agents)) {
      status.textContent = (r && r.error) || "The cloud computer did not answer. It wakes on the next request — try Refresh in a moment.";
      return;
    }
    const agents = r.data.agents;
    window.__croweAgentNames = Object.fromEntries(agents.map((x) => [x.id, x.name]));
    status.textContent = agents.filter((a) => a.installed).length + " of " + agents.length + " agents ready.";
    list.innerHTML = agents.map((a) => row(a)).join("");
    list.querySelectorAll("[data-ask]").forEach((btn) => btn.addEventListener("click", () => toggleAsk(el, btn.dataset.ask)));
    list.querySelectorAll("[data-run]").forEach((btn) => btn.addEventListener("click", () => run(el, btn.dataset.run)));
  }

  function row(a) {
    const state = a.installed
      ? '<span class="mirror-agents-pill is-ready">Ready</span>'
      : '<span class="mirror-agents-pill">Not installed</span>';
    const action = !a.installed ? ""
      : a.mode === "run"
        ? `<button type="button" class="mirror-agents-ask" data-ask="${esc(a.id)}">Ask</button>`
        : `<span class="mirror-agents-open">Open a terminal and type <code>${esc(a.bin)}</code></span>`;
    const ask = a.installed && a.mode === "run"
      ? `<div class="mirror-agents-form" data-form="${esc(a.id)}" hidden>
           <label>Ask ${esc(a.name)}<textarea data-prompt="${esc(a.id)}" rows="3" spellcheck="false" autocorrect="off" autocapitalize="off" placeholder="${esc(a.placeholder || "What should it do in ~/persist?")}"></textarea></label>
           <div class="mirror-agents-actions"><button type="button" class="mirror-agents-run" data-run="${esc(a.id)}">Run</button>
           <span class="mirror-agents-note" data-note="${esc(a.id)}" role="status" aria-live="polite"></span></div>
           <pre class="mirror-agents-out" data-out="${esc(a.id)}" hidden></pre>
         </div>`
      : "";
    return `<div class="mirror-agents-row"><div class="mirror-agents-row-head"><div class="mirror-agents-id"><b>${esc(a.name)}</b><span>${esc(a.blurb || "")}</span></div>${state}</div>${action}${ask}</div>`;
  }

  function toggleAsk(el, id) {
    const form = el.querySelector(`[data-form="${CSS.escape(id)}"]`);
    if (!form) return;
    form.hidden = !form.hidden;
    if (!form.hidden) { const ta = form.querySelector("textarea"); if (ta) ta.focus(); }
  }

  async function run(el, id) {
    const ta = el.querySelector(`[data-prompt="${CSS.escape(id)}"]`);
    const note = el.querySelector(`[data-note="${CSS.escape(id)}"]`);
    const out = el.querySelector(`[data-out="${CSS.escape(id)}"]`);
    const btn = el.querySelector(`[data-run="${CSS.escape(id)}"]`);
    const prompt = ta ? ta.value.trim() : "";
    if (!prompt) { note.textContent = "Write the ask first."; return; }
    btn.disabled = true;
    note.textContent = "Starting on your cloud computer…";
    out.hidden = true;
    let r;
    try { r = await transport().machine("/v1/agents/run", { agent: id, prompt, async: true }); }
    catch (e) { r = { error: String(e && e.message || e) }; }
    btn.disabled = false;
    if (!r || r.error || !r.data) { note.textContent = (r && r.error) || "The ask did not go through."; return; }
    ta.value = "";
    note.textContent = "Started. It runs on your cloud computer even if you close the app; if it needs a decision it waits for your answer.";
    const sid = r.data.session_id;
    const ledger = document.querySelector(".phone-mirror [data-sessions]");
    if (ledger) {
      ledger.dispatchEvent(new CustomEvent("crowe:open-session", { detail: { id: sid } }));
      const form = el.querySelector(`[data-form="${CSS.escape(id)}"]`);
      if (form) setTimeout(() => { form.hidden = true; note.textContent = ""; }, 4000);
    }
  }

  /* The mirror mounts its hosts view on demand and remounts it as the person
     moves around the app, so watch for the view and add the card once per
     mount. Cloud pairings only: a desktop companion has no agent layer. */
  function tryMount() {
    const t = transport();
    if (!t || typeof t.cloud !== "function" || !t.cloud()) return;
    const hosts = document.querySelector(".phone-mirror [data-hosts]");
    if (!hosts || hosts.querySelector("[data-agents]")) return;
    const hostCard = hosts.querySelector("[data-host-card]");
    if (!hostCard) return;
    const el = section();
    hostCard.after(el);
    mountedFor = hosts;
    load(el);
  }
  const mo = new MutationObserver(() => { tryMount(); });
  if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true });
  tryMount();
})();
