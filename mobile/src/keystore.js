/* The key store on the cloud computer: the phone's face of the vault.
 *
 * The computer holds the person's own API keys server-side (POST
 * /v1/secrets to save, /v1/secrets/list for names, /v1/secrets/delete to
 * revoke) and injects them into agent runs and terminal sessions as
 * environment variables, scoped to this one account. Values are
 * write-only: no route returns one, so this screen can only ever show
 * names — after a save, a key exists here as a name, a save date, and a
 * record of its use. Masked dots would be theater; metadata is trust.
 *
 * Use is visible, value invisible: the computer's activity list (/audit)
 * records every application an agent filled and which fields came from
 * the key store (by env var name, value redacted), plus every key saved
 * or removed. Those entries are this screen's receipts. Plain agent runs
 * inject keys silently and the record does not name which keys a run
 * used, so no receipt is invented for them.
 *
 * Shape follows agents.js: one self-contained file, cloud pairings only,
 * mounted into the mirror's hosts view under the Sessions ledger, styles
 * in phone-mirror.css under the .mirror-keystore names. The machine
 * token never leaves the bridge.
 */
(() => {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const transport = () => window.croweMirrorTransport;
  const when = (iso) => {
    const d = new Date(iso || "");
    return isNaN(d) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };

  function section() {
    const el = document.createElement("section");
    el.className = "mirror-keystore";
    el.dataset.keystore = "";
    el.innerHTML = [
      '<div class="mirror-keystore-head"><div><p class="mirror-eyebrow">On your cloud computer</p><h2 class="mirror-keystore-title">Key store</h2></div>',
      '<button type="button" class="mirror-icon" data-keys-refresh aria-label="Refresh key store">Refresh</button></div>',
      '<p class="mirror-keystore-status" data-keys-status role="status" aria-live="polite">Reading your key store\u2026</p>',
      '<div class="mirror-keystore-list" data-keys-list></div>',
      '<div data-keys-receipts></div>',
      '<form class="mirror-keystore-form" data-keys-form>',
      '<p class="mirror-keystore-ask">Add a key an agent asked for — or one it will need.</p>',
      '<label>Key name<input data-key-name type="text" spellcheck="false" autocorrect="off" autocapitalize="characters" placeholder="ANTHROPIC_API_KEY" /></label>',
      '<label>Key value<input data-key-value type="password" autocomplete="off" spellcheck="false" autocorrect="off" autocapitalize="off" placeholder="Paste the key — it is never shown again" /></label>',
      '<p class="mirror-keystore-scope">Stored in your key store on your cloud computer. Agents and terminals on this computer receive it as an environment variable at run time. The value is never shown again, never appears in chat, and is never written to a session record or the activity list. Revoke it any time; agents stop using it immediately.</p>',
      '<div class="mirror-keystore-actions"><button type="submit" class="mirror-keystore-save">Save &amp; let agents use it</button>',
      '<span class="mirror-keystore-note" data-keys-note role="status" aria-live="polite"></span></div></form>',
      '<p class="mirror-keystore-foot">Names only, by design: the computer never sends a saved value back to this phone.</p>',
    ].join("");
    el.querySelector("[data-keys-refresh]").addEventListener("click", () => load(el));
    el.querySelector("[data-keys-form]").addEventListener("submit", (ev) => { ev.preventDefault(); save(el); });
    return el;
  }

  async function load(el) {
    const status = el.querySelector("[data-keys-status]");
    const list = el.querySelector("[data-keys-list]");
    const t = transport();
    if (!t || typeof t.machine !== "function") { status.textContent = "This build cannot reach the key store yet."; return; }
    let r;
    try { r = await t.machine("/v1/secrets/list", {}); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || !Array.isArray(r.data.names)) {
      status.textContent = (r && r.error) || "The cloud computer did not answer. It wakes on the next request — try Refresh in a moment.";
      return;
    }
    const names = r.data.names;
    status.textContent = names.length ? `${names.length} key${names.length === 1 ? "" : "s"} stored.` : "No keys stored yet.";
    list.innerHTML = names.map((n) => `<div class="mirror-keystore-row">
      <code class="mirror-keystore-name">${esc(n)}</code>
      <button type="button" class="mirror-keystore-revoke" data-key-revoke="${esc(n)}">Revoke</button>
    </div>`).join("");
    list.querySelectorAll("[data-key-revoke]").forEach((btn) =>
      btn.addEventListener("click", () => revoke(el, btn)));
    loadReceipts(el);
  }

  /* Receipts from the computer's activity list: what was filled with a
     stored key, and the store's own saves and revocations. Best-effort —
     if the list does not answer, the store above still stands. */
  async function loadReceipts(el) {
    const box = el.querySelector("[data-keys-receipts]");
    let r;
    try { r = await transport().machine("/audit", { limit: 50 }); } catch { r = null; }
    if (!r || r.error || !r.data || !Array.isArray(r.data.entries)) { box.innerHTML = ""; return; }
    const rows = [];
    for (const e of r.data.entries) {
      if (!e || rows.length >= 6) break;
      if (e.kind === "application") {
        const used = [...new Set((e.fields || []).filter((f) => f && f.secret && f.envName).map((f) => f.envName))];
        if (used.length) rows.push(`<p class="mirror-keystore-receipt">Filled <b>${esc(e.target || "an application")}</b> · used ${used.map((n) => `<code>${esc(n)}</code>`).join(", ")} · ${esc(when(e.at))}</p>`);
      } else if (e.kind === "secret" && e.action === "save") {
        rows.push(`<p class="mirror-keystore-receipt">Key saved · <code>${esc(e.name || "")}</code> · ${esc(when(e.at))}</p>`);
      } else if (e.kind === "secret" && e.action === "delete") {
        rows.push(`<p class="mirror-keystore-receipt">Key revoked · <code>${esc(e.name || "")}</code> · ${esc(when(e.at))}</p>`);
      }
    }
    box.innerHTML = rows.length ? `<p class="mirror-keystore-group">Recent key activity</p>${rows.join("")}` : "";
  }

  async function save(el) {
    const nameEl = el.querySelector("[data-key-name]");
    const valueEl = el.querySelector("[data-key-value]");
    const note = el.querySelector("[data-keys-note]");
    const btn = el.querySelector(".mirror-keystore-save");
    const name = nameEl.value.trim();
    const value = valueEl.value;
    if (!name) { note.textContent = "Name the key first — the env var name the agent expects."; return; }
    if (!value) { note.textContent = "Paste the key value first."; return; }
    btn.disabled = true;
    note.textContent = "Saving to your key store\u2026";
    let r;
    try { r = await transport().machine("/v1/secrets", { name, value }); } catch (e) { r = { error: String(e && e.message || e) }; }
    btn.disabled = false;
    if (!r || r.error || !r.data || !r.data.ok) { note.textContent = (r && r.error) || "The key was not saved."; return; }
    nameEl.value = "";
    valueEl.value = "";
    note.textContent = `Saved. ${r.data.name} exists now as a name — its value is not shown again.`;
    load(el);
  }

  /* Revocation is one decision, made twice on purpose: the first tap arms
     the button, the second confirms. No dialog, no ambiguity about which
     key is going. */
  async function revoke(el, btn) {
    const name = btn.dataset.keyRevoke;
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = "Tap again to revoke";
      setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ""; btn.textContent = "Revoke"; } }, 4000);
      return;
    }
    btn.disabled = true;
    let r;
    try { r = await transport().machine("/v1/secrets/delete", { name }); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || !r.data.ok) {
      btn.disabled = false;
      btn.textContent = (r && r.error) || "Not revoked — try again";
      return;
    }
    load(el);
  }

  function tryMount() {
    const t = transport();
    if (!t || typeof t.cloud !== "function" || !t.cloud()) return;
    const hosts = document.querySelector(".phone-mirror [data-hosts]");
    if (!hosts || hosts.querySelector("[data-keystore]")) return;
    const anchor = hosts.querySelector("[data-sessions]") || hosts.querySelector("[data-agents]") || hosts.querySelector("[data-host-card]");
    if (!anchor) return;
    const el = section();
    anchor.after(el);
    load(el);
  }
  const mo = new MutationObserver(() => { tryMount(); });
  if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true });
  tryMount();
})();
