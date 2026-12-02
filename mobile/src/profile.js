/* The application profile on the cloud computer.
 *
 * When an agent fills an application on the person's behalf, the values
 * come from three scoped places: this profile (POST /v1/profile/get to
 * read, POST /v1/profile to save), the key store, and maps lookups. This
 * screen is the profile's editor: the contact details and the address an
 * application is allowed to ask for — the computer's whitelist, nothing
 * else. The profile lives on the computer, not on this phone; saving
 * replaces the stored profile with the sanitized whole, so the form
 * starts from what the computer returned and sends it back complete.
 *
 * Shape follows agents.js: one self-contained file, cloud pairings only,
 * mounted into the mirror's hosts view under the Key store, styles in
 * phone-mirror.css under the .mirror-profile names. The machine token
 * never leaves the bridge.
 */
(() => {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const transport = () => window.croweMirrorTransport;

  // The computer's whitelist (src/apply.js PROFILE_FIELDS): flat contact
  // fields, plus the address as its own object.
  const CONTACT = [
    ["fullName", "Full name"], ["firstName", "First name"], ["lastName", "Last name"],
    ["email", "Email"], ["phone", "Phone"], ["company", "Company"],
    ["title", "Title"], ["website", "Website"],
  ];
  const ADDRESS = [
    ["street", "Street"], ["city", "City"], ["state", "State"],
    ["postalCode", "Postal code"], ["country", "Country"],
  ];
  let loaded = {};

  const field = (group, name, label, value) =>
    `<label>${esc(label)}<input data-profile-${group}="${esc(name)}" type="text" spellcheck="false" autocorrect="off" autocapitalize="off" value="${esc(value || "")}" /></label>`;

  function section() {
    const el = document.createElement("section");
    el.className = "mirror-profile";
    el.dataset.profile = "";
    el.innerHTML = [
      '<div class="mirror-profile-head"><div><p class="mirror-eyebrow">On your cloud computer</p><h2 class="mirror-profile-title">Profile</h2></div>',
      '<button type="button" class="mirror-icon" data-profile-refresh aria-label="Refresh profile">Refresh</button></div>',
      '<p class="mirror-profile-status" data-profile-status role="status" aria-live="polite">Reading your profile\u2026</p>',
      '<form class="mirror-profile-form" data-profile-form>',
      `<div class="mirror-profile-fields">${CONTACT.map(([n, l]) => field("contact", n, l, "")).join("")}</div>`,
      '<p class="mirror-profile-group">Address</p>',
      `<div class="mirror-profile-fields">${ADDRESS.map(([n, l]) => field("address", n, l, "")).join("")}</div>`,
      '<div class="mirror-profile-actions"><button type="submit" class="mirror-profile-save">Save profile</button>',
      '<span class="mirror-profile-note" data-profile-note role="status" aria-live="polite"></span></div></form>',
      '<p class="mirror-profile-foot">Agents filling an application draw on these details — and only these. Stored on your cloud computer, nowhere else; clearing a field and saving removes it.</p>',
    ].join("");
    el.querySelector("[data-profile-refresh]").addEventListener("click", () => load(el));
    el.querySelector("[data-profile-form]").addEventListener("submit", (ev) => { ev.preventDefault(); save(el); });
    return el;
  }

  function fill(el, profile) {
    loaded = profile || {};
    for (const [n] of CONTACT) {
      const input = el.querySelector(`[data-profile-contact="${n}"]`);
      if (input) input.value = loaded[n] || "";
    }
    const addr = loaded.address || {};
    for (const [n] of ADDRESS) {
      const input = el.querySelector(`[data-profile-address="${n}"]`);
      // The computer also accepts the address fields flat; the nested
      // object is canonical, the flat value is its fallback.
      if (input) input.value = addr[n] || loaded[n] || "";
    }
  }

  async function load(el) {
    const status = el.querySelector("[data-profile-status]");
    const t = transport();
    if (!t || typeof t.machine !== "function") { status.textContent = "This build cannot reach the profile yet."; return; }
    let r;
    try { r = await t.machine("/v1/profile/get", {}); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (!r || r.error || !r.data || typeof r.data.profile !== "object" || !r.data.profile) {
      status.textContent = (r && r.error) || "The cloud computer did not answer. It wakes on the next request — try Refresh in a moment.";
      return;
    }
    fill(el, r.data.profile);
    const set = Object.keys(r.data.profile).length;
    status.textContent = set ? "Your saved details, as the computer holds them." : "Nothing saved yet. Fill in what an application may use, then save.";
  }

  async function save(el) {
    const note = el.querySelector("[data-profile-note]");
    const btn = el.querySelector(".mirror-profile-save");
    // Start from the stored profile so a field this form does not show
    // (the computer may hold flat address values) is not silently dropped.
    const profile = { ...loaded };
    for (const [n] of CONTACT) {
      const input = el.querySelector(`[data-profile-contact="${n}"]`);
      const v = input ? input.value.trim() : "";
      if (v) profile[n] = v; else delete profile[n];
    }
    const addr = {};
    for (const [n] of ADDRESS) {
      const input = el.querySelector(`[data-profile-address="${n}"]`);
      const v = input ? input.value.trim() : "";
      if (v) addr[n] = v;
      delete profile[n]; // the nested object is canonical; the flat copy goes
    }
    if (Object.keys(addr).length) profile.address = addr; else delete profile.address;
    btn.disabled = true;
    note.textContent = "Saving to your cloud computer\u2026";
    let r;
    try { r = await transport().machine("/v1/profile", { profile }); } catch (e) { r = { error: String(e && e.message || e) }; }
    btn.disabled = false;
    if (!r || r.error || !r.data || !r.data.ok) { note.textContent = (r && r.error) || "The profile was not saved."; return; }
    fill(el, r.data.profile || profile);
    note.textContent = "Saved on your cloud computer.";
  }

  function tryMount() {
    const t = transport();
    if (!t || typeof t.cloud !== "function" || !t.cloud()) return;
    const hosts = document.querySelector(".phone-mirror [data-hosts]");
    if (!hosts || hosts.querySelector("[data-profile]")) return;
    const anchor = hosts.querySelector("[data-keystore]") || hosts.querySelector("[data-sessions]") || hosts.querySelector("[data-agents]") || hosts.querySelector("[data-host-card]");
    if (!anchor) return;
    const el = section();
    anchor.after(el);
    load(el);
  }
  const mo = new MutationObserver(() => { tryMount(); });
  if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true });
  tryMount();
})();
