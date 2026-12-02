// Crowe Logic mobile — the bridge the renderer talks to on a phone.
//
// On the desktop, window.crowe is preload.js forwarding IPC to a Node main
// process that owns a workspace: a shell, a file tree, a git checkout, an MCP
// client. None of that exists inside an iOS or Android webview, and pretending
// otherwise is how a port ships a Files pane that lists nothing and a terminal
// that hangs. So this file re-implements the same surface with three honest
// classes of answer:
//
//   real     — the gateway (chat, the agent loop, the catalog), Crowe ID,
//              sessions, the grower's records, provider keys, settings.
//   local    — persisted through Capacitor Preferences instead of userData,
//              so the phone keeps its own sessions and its own grow log.
//   refused  — the workspace capabilities, which return a stated reason
//              rather than an empty success. A pane that says "no shell on
//              iOS" is usable; one that spins forever is not.
//
// Every method keeps the desktop's return shape, because the renderer is
// copied here unmodified and reads those shapes directly. When you change a
// handler in main.js, change its twin here — scripts/test-mobile-bridge.js
// fails the build if the two surfaces drift apart.

(function () {
  "use strict";

  const CAP = window.Capacitor || null;
  const NATIVE = Boolean(CAP && typeof CAP.isNativePlatform === "function" && CAP.isNativePlatform());
  const PLATFORM = (CAP && CAP.getPlatform && CAP.getPlatform()) || "web";
  const plugin = (name) => (CAP && CAP.Plugins && CAP.Plugins[name]) || null;

  const CROWE_ID = "https://id.crowelogic.com/realms/crowe";
  const CROWE_ID_CLIENT = "crowe-cli";
  // The redirect the authorization server sends the code back to. A custom
  // scheme rather than a loopback port: a phone has no localhost the browser
  // and the app agree on, and App.addListener("appUrlOpen") is how the code
  // gets home. Overridable from settings so a build using its own Crowe ID
  // client can point at whatever that client has registered.
  const DEFAULT_REDIRECT = "com.crowelogic.mobile://auth/callback";

  const RATE_IN = 1.25 / 1e6, RATE_OUT = 10 / 1e6;   // same display rates as main.js
  const MAX_ROUNDS = 12;        // half the desktop's: no shell means far shorter loops
  const TOOL_RESULT_MAX = 4000;
  const ROOMS_OFF = "Rooms run several agents against one workspace, which lives on the desktop. Open the room there; this phone can drive that machine but cannot host it.";
  // Long command output matters at both ends: what ran is at the top, why it
  // failed is at the bottom. The turn loop slices tool text to TOOL_RESULT_MAX
  // before it reaches the model, which would keep the top and throw away the
  // reason — so machine output is clipped from the middle first, and the
  // per-stream budgets below add up to less than that cap.
  const REMOTE_OUT_MAX = 2200, REMOTE_ERR_MAX = 1200;
  function clip(text, max) {
    const s = String(text);
    if (s.length <= max) return s;
    const head = Math.floor(max * 0.35), tail = max - head - 40;
    return `${s.slice(0, head)}\n... ${s.length - head - tail} bytes cut ...\n${s.slice(-tail)}`;
  }
  const CONTEXT_BUDGET_CHARS = 120000;

  // ─── Storage ───────────────────────────────────────────────────────────────
  // Preferences on a device, localStorage in a plain browser (`npm run serve`).
  // Both are async here so the caller cannot come to depend on the synchronous
  // one and then break on the platform that is actually shipped.
  const Preferences = plugin("Preferences");
  const store = {
    async get(key) {
      try {
        // Secrets live in the Keychain when vault.js is present (see mobile/src/vault.js).
        if (window.croweVault && window.croweVault.handles(key)) { const v = await window.croweVault.get(key); return v ? JSON.parse(v) : null; }
        if (Preferences) { const { value } = await Preferences.get({ key }); return value ? JSON.parse(value) : null; }
        const raw = localStorage.getItem("crowe:" + key);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    },
    async set(key, value, options) {
      const json = JSON.stringify(value);
      try {
        if (window.croweVault && window.croweVault.handles(key)) { await window.croweVault.set(key, json, options); return true; }
        if (Preferences) await Preferences.set({ key, value: json });
        else localStorage.setItem("crowe:" + key, json);
        return true;
      } catch { return false; }
    },
    async remove(key) {
      try {
        if (window.croweVault && window.croweVault.handles(key)) { await window.croweVault.remove(key); return; }
        if (Preferences) await Preferences.remove({ key });
        else localStorage.removeItem("crowe:" + key);
      } catch { /* nothing to remove is not a failure */ }
    },
  };

  // ─── Config ────────────────────────────────────────────────────────────────
  // Mirrors DEFAULTS in main.js, minus the fields that describe a workspace.
  // autonomy defaults a tier lower than the desktop's: "edit" there means the
  // agent may write files in a folder you chose, and there is no such folder
  // here — on a phone the only thing it can write is the grow log, which is
  // what the tier now gates.
  const DEFAULTS = {
    baseUrl: "https://api.crowelogic.com",
    model: "crowelm",
    token: "",
    refreshToken: "",
    authRedirect: DEFAULT_REDIRECT,
    autonomy: "edit",
    autoApprove: false,
    approvals: "high-risk",
    /* Brisk, as the desktop. 1.0 shipped "reading" here on the theory that a
       phone in a hand reads along; on a real turn that pace ran to 150 s and
       the founder, watching a grower wait, called it too slow. Reading stays
       a choice in Settings. */
    textPace: "brisk",
    /* The developer chrome: which expert answered, tool calls, token counts and
       cost under each reply, and the strip above the tabs. Off for a grower;
       one switch in Settings (mobile-ui.js) turns it on. The desktop renderer
       is untouched: the phone toggles a class on <body> and mobile.css does
       the hiding. */
    showUsage: false,
    verifier: false,          // the verifier is a second full turn; too expensive on cellular by default
    turnBudgetUsd: 2,
    telemetry: true,
    onboarded: false,
    // The machine this phone may drive, and the token that proves it may.
    // Empty means the remote tools do not exist at all — they are not offered
    // to the model, so it cannot claim a shell it has no way to reach.
    remoteUrl: "",
    remoteToken: "",
    licenseWorkspaceId: "",
    keys: {},
  };
  const TIERS = new Set(["plan", "readonly", "edit", "execute"]);
  let config = { ...DEFAULTS };
  let BUILD = { version: "0.0.0" };

  const ready = (async () => {
    const saved = await store.get("config");
    if (saved && typeof saved === "object") config = { ...DEFAULTS, ...saved };
    if (!TIERS.has(config.autonomy)) config.autonomy = DEFAULTS.autonomy;
    if (!/^https?:\/\//i.test(config.baseUrl || "")) config.baseUrl = DEFAULTS.baseUrl;
    try { BUILD = await (await fetch("build.json")).json(); } catch { /* dev serve without a build stamp */ }
  })();

  async function saveConfig(patch) {
    const oldSubject = patch.token && isCloudRemote() && decodeJwt(config.token)?.sub;
    if (oldSubject && decodeJwt(patch.token)?.sub !== oldSubject) {
      patch = { ...patch, remoteUrl: "", remoteToken: "" };
    }
    if (isCloudRemote() && ((patch.remoteUrl !== undefined && patch.remoteUrl !== config.remoteUrl) ||
        (patch.remoteToken !== undefined && patch.remoteToken !== config.remoteToken))) cloudTerminal.detach();
    for (const [k, v] of Object.entries(patch || {})) {
      if (k === "autonomy" && !TIERS.has(v)) continue;
      if (k === "token" && v === "") continue;        // blank means "keep current", as Settings promises
      config[k] = v;
    }
    await store.set("config", config);
    return config;
  }
  async function forgetDeletedAccount() {
    authGeneration++;
    config.token = "";
    const patch = isCloudRemote() ? { remoteUrl: "", remoteToken: "" } : {};
    await saveConfig({ ...patch, refreshToken: "" });
    announceRemote();
  }
  const base = () => String(config.baseUrl || DEFAULTS.baseUrl).replace(/\/$/, "");

  // What the renderer is told about this install. ptyAvailable is false and
  // stays false: it is the flag the terminal pane reads before it tries.
  function publicConfig() {
    return {
      baseUrl: config.baseUrl, hasToken: Boolean(config.token), cwd: "",
      autoApprove: Boolean(config.autoApprove), autonomy: config.autonomy,
      approvals: config.approvals, textPace: config.textPace, verifier: Boolean(config.verifier),
      showUsage: Boolean(config.showUsage),
      turnBudgetUsd: config.turnBudgetUsd, telemetry: Boolean(config.telemetry),
      onboarded: Boolean(config.onboarded), mcp: [], ptyAvailable: false,
      version: BUILD.version, platform: PLATFORM, mobile: true,
      // The paired machine, never its token. publicConfig is what the renderer
      // reads and what a panel could print; the credential stays in the bridge.
      remote: { configured: remoteConfigured(), host: remoteBase(), cloud: isCloudRemote() },
    };
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────
  /* Two ways out of a Capacitor webview, and the app needs both.

     window.fetch is the real thing: it streams, which is the whole point of a
     token-by-token reply. But the page origin is capacitor://localhost or
     https://localhost, so every gateway call is cross-origin and dies unless
     api.crowelogic.com sends CORS headers back to those origins.

     CapacitorHttp goes through the native HTTP stack, where same-origin policy
     does not apply — and cannot stream, because the plugin hands back one
     finished body.

     So: stream over fetch, and if the network layer itself refuses (which is
     what a blocked preflight looks like from in here — a TypeError, no status),
     repeat the call natively and return it whole. The reply arrives in one
     piece instead of a word at a time, which is a visible downgrade and a
     working app, in that order. */
  const CapHttp = (CAP && CAP.CapacitorHttp) || plugin("CapacitorHttp");
  function corsBlocked(e) {
    return e instanceof TypeError || /Failed to fetch|Load failed|NetworkError|CORS/i.test(String(e || ""));
  }
  async function nativePost(url, headers, body) {
    if (!CapHttp) return null;
    // The desktop companion's shared-terminal routes (/sessions/…, /draft/…)
    // answer at once or not at all, so they fail fast. The cloud computer's
    // control routes (/v1/…) may first wake the sandbox, which takes longer
    // than 10 s; giving them the fast budget made the session watch report
    // the computer as unreachable while it was simply waking.
    const path = (() => { try { return new URL(url).pathname; } catch { return ""; } })();
    const longRun = /^\/v1\/(agents\/run|applications\/fill|run|image)$/.test(path);
    const readTimeout = longRun ? 650000 : path.startsWith("/v1/") ? 90000 : /\/(sessions|draft)\//.test(path) ? 10000 : 650000;
    // Capacitor iOS uses connectTimeout as URLRequest.timeoutInterval, even
    // while waiting for the reply. Keep its timeout at the response budget;
    // Android has separate connect and read limits.
    const connectTimeout = PLATFORM === "ios" ? readTimeout : 5000;
    const res = await CapHttp.request({ url, method: "POST", headers, data: body, responseType: "text", connectTimeout, readTimeout });
    const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? "");
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text };
  }

  // ─── The machine at the other end ──────────────────────────────────────────
  /* A phone cannot run a shell — iOS will not fork a process for you, and the
     bridge says so everywhere else in this file. What it can do is drive a
     machine that can. Crowe Terminal is already that server: /run, /read_file
     and /write_file over bearer auth, running under launchd on the desktop.

     Reached over Tailscale, so the shell is never on the public internet: both
     devices are already on the tailnet, the address is a 100.x one that only
     resolves inside it, and the token is checked on every call.

     Native HTTP, not fetch. The tailnet address is plain http on a private
     network — a webview would refuse it as mixed content from an https origin
     and, on Android, `allowMixedContent: false` in capacitor.config.json says
     so explicitly. CapacitorHttp is also how these calls avoid the CORS wall
     the token endpoint taught us about. */
  const remoteBase = () => String(config.remoteUrl || "").replace(/\/$/, "");
  const remoteConfigured = () => Boolean(remoteBase());
  /* The Crowe cloud computer: a private Linux sandbox per Crowe ID, at the root
     of its own host because pairAddress() keeps only the origin. It answers the
     same /health, /run, /read_file, /write_file and /audit as the desktop
     companion, so every tool below works against it unchanged. It is paired
     with the user's own Crowe ID (POST /v1/pair), never with a pasted secret. */
  const CLOUD_COMPUTER = "https://computer.crowelogic.com";
  const isCloudRemote = () => remoteBase() === CLOUD_COMPUTER;

  // ─── Files the user hands the phone ────────────────────────────────────────
  /* iOS and Android do not give an app the filesystem; they give it a document
     picker and whatever the user chose in it. This store is that grant, held
     in memory for the session: mobile-ui.js registers what the picker
     returned, and the file tools answer `phone:` paths from it — paired or
     not, because these files are already in the app's hands. Per-file, by the
     user's own tap, which is the platforms' consent model and honest here too.

     Nothing writes back into the phone's storage. A webview cannot save into
     an arbitrary picked location (iOS wants a document-scoped bookmark, which
     a picker <input> does not carry), so an edited copy leaves through the
     share sheet — the exit the platform actually offers. The chips row in
     mobile-ui.js is where that handoff lives.

     Session-scoped on purpose: holding a user's document contents in
     localStorage would outlive the conversation the grant was made for. */
  const phoneFiles = new Map();               // name -> { content, at }
  /* Photos are a second grant, kept apart from text files because they travel
     differently. A text file waits at a phone: path for a tool to read it. A
     photo rides inside the next turn itself, as an image part on the user's
     message, and that turn goes to CroweLM Vision whatever the words would
     have routed to. Pending until sent, then cleared: a photo is looked at
     once, on purpose, and never lands in the saved session. */
  const phoneImages = new Map();              // name -> { dataUrl, at }
  const PHONE_IMAGE_MAX = 4 * 1024 * 1024;    // data URL length; the composer downsizes to ~1280px first
  const PHONE_FILE_MAX = 512 * 1024;
  const phoneListeners = new Set();
  const phoneNotify = () => { for (const fn of phoneListeners) { try { fn(); } catch {} } };
  const publicCache = new Map();               // path -> { data, at }, see crowePhone.publicJson
  window.crowePhone = {
    max: PHONE_FILE_MAX,
    // For phone-only scripts that call the gateway themselves (speak.js): the
    // current bearer, after auth.status() has had its chance to refresh it.
    accessToken: () => config.token || null,
    add(name, content) {
      name = String(name || "").replace(/[/\\]/g, "_").trim();
      if (!name) return { error: "a file needs a name" };
      content = String(content ?? "");
      if (content.length > PHONE_FILE_MAX) return { error: `over the ${Math.round(PHONE_FILE_MAX / 1024)} KB cap` };
      phoneFiles.set(name, { content, at: Date.now() });
      phoneNotify();
      return { ok: true, name };
    },
    remove(name) { phoneFiles.delete(String(name || "")); phoneImages.delete(String(name || "")); phoneNotify(); },
    list() { return [...phoneFiles.entries()].map(([name, f]) => ({ name, size: f.content.length, at: f.at })); },
    get(name) { const f = phoneFiles.get(String(name || "")); return f ? f.content : null; },
    onChange(fn) { phoneListeners.add(fn); return () => phoneListeners.delete(fn); },
    addImage(name, dataUrl) {
      name = String(name || "photo.jpg").replace(/[/\\]/g, "_").trim() || "photo.jpg";
      dataUrl = String(dataUrl || "");
      if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) return { error: "not an image" };
      if (dataUrl.length > PHONE_IMAGE_MAX) return { error: "photo too large even after downsizing" };
      let key = name, n = 2;
      while (phoneImages.has(key)) key = name.replace(/(\.[^.]+)?$/, ` ${n++}$1`);
      phoneImages.set(key, { dataUrl, at: Date.now() });
      phoneNotify();
      return { ok: true, name: key };
    },
    images() { return [...phoneImages.entries()].map(([name, p]) => ({ name, size: p.dataUrl.length, at: p.at })); },
    /* A public GET on the gateway, parsed, cached for a minute, never thrown.
       The Founding Growers roster reads through this; a pane that fails quietly
       needs a call that does the same. fetch first, native when CORS refuses,
       and null when neither answers. */
    async publicJson(path, ttlMs = 60000) {
      await ready;
      const key = String(path || "");
      const hit = publicCache.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.data;
      const url = `${base()}${key}`;
      const headers = { Accept: "application/json" };
      let text = null;
      try {
        const r = await fetch(url, { headers });
        if (!r.ok) return hit ? hit.data : null;
        text = await r.text();
      } catch (e) {
        if (!corsBlocked(e) || !CapHttp) return hit ? hit.data : null;
        try {
          const r = await CapHttp.request({ url, method: "GET", headers, responseType: "text" });
          if (r.status < 200 || r.status >= 300) return hit ? hit.data : null;
          text = typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? null);
        } catch { return hit ? hit.data : null; }
      }
      try {
        const data = JSON.parse(text);
        publicCache.set(key, { data, at: Date.now() });
        return data;
      } catch { return hit ? hit.data : null; }
    },
    async share(name) {
      const f = phoneFiles.get(String(name || ""));
      if (!f) return { error: "no such file" };
      const Share = plugin("Share");
      if (Share) { await Share.share({ title: name, text: f.content }).catch(() => {}); return { ok: true }; }
      // Browser preview: the share sheet does not exist, but the copy does.
      await navigator.clipboard?.writeText(f.content).catch(() => {});
      return { ok: true, copied: true };
    },
  };

  /* Things that outlive the command that made them.

     Found by watching this app in real use: from a phone, at Edit tier, the
     agent wrote a shell script, chmod'd it, and installed a LaunchAgent — a
     daemon that now starts on every login. Nothing asked, and nothing was
     wrong: write_file plus run_command is persistence, and that is the design
     reaching its logical end rather than a bug in it.

     What makes a phone different from a laptop here is not the power, it is the
     evidence. On a laptop you watch it happen in a terminal you are already
     looking at. On a phone you approve a sentence in a chat bubble and the
     result is a background process on a machine in another building.

     So the tier still decides what class of thing is allowed, and this decides
     what deserves a second look regardless of tier. Deliberately small: a list
     that flags everything is a list people tap through without reading. */
  const PERSISTENCE = [
    [/\bLaunch(Agents|Daemons)\b/i, "installs something that runs at every login"],
    [/\blaunchctl\s+(load|bootstrap|enable|submit)\b/i, "registers a background service with launchd"],
    [/\bcrontab\b|\/etc\/cron/i, "schedules a job that keeps running"],
    [/\bsystemctl\s+enable\b/i, "enables a service at boot"],
    [/(^|\s|\/)\.(zshrc|bashrc|bash_profile|profile|zprofile|zshenv)\b/, "changes what runs in every new shell"],
    [/\bdefaults\s+write\b.*\b(LoginItems|AutoLaunch)/i, "adds a login item"],
    [/^\s*sudo\b|\s\|\s*sudo\b|&&\s*sudo\b/, "runs as root"],
    [/\bssh-keygen\b|authorized_keys/i, "changes who can log in to this machine"],
  ];
  /* Programs that want a keyboard.

     Lifted out of the console so scripts/test-mobile-shell.js can exercise it:
     the first version matched on the program name alone and refused
     `claude -p "..."` — the very form its own error message recommends.
     Being wrong about that is worse than not checking, because it teaches the
     user the feature is broken. */
  // Nothing here has a useful one-shot form, so the name alone is enough.
  const INTERACTIVE = new Set([
    "vim", "vi", "nvim", "nano", "emacs", "pico",
    "top", "htop", "btop", "less", "more", "man", "tmux", "screen",
    "irb", "psql", "mysql", "sqlite3", "ftp", "telnet", "watch",
  ]);
  /* These are interactive when invoked bare and perfectly usable with the
     right flag — which matters, because the refusal message recommends
     exactly those flags. Matching on the program name alone blocked
     `claude -p "..."`, the alternative it had just suggested. */
  const ONE_SHOT = {
    claude: /(^|\s)(-p\b|--print\b)/,
    codex: /(^|\s)(exec\b|-p\b|--print\b)/,
    ssh: /^\S+\s+\S+\s+\S/,
  };
  const REPL_ALONE = new Set(["python", "python3", "node", "ruby", "php", "R", "julia", "bash", "zsh", "sh", "fish"]);

  function needsKeyboard(command) {
    const text = String(command || "").trim();
    const head = text.split(/\s+/)[0].replace(/^.*\//, "");
    const bare = text.split(/\s+/).length === 1;
    if (INTERACTIVE.has(head)) return head;
    if (ONE_SHOT[head]) return ONE_SHOT[head].test(text) ? null : head;
    if (bare && REPL_ALONE.has(head)) return head;
    return null;
  }
  window.__croweNeedsKeyboard = needsKeyboard;

  /* One question, asked the same way everywhere a person stands between the
     agent and a consequence. mobile-ui.js draws it as a sheet that names the
     machine, the tier and the exact text; without the UI (tests, a desktop
     browser) it degrades to the system confirm with the same words. */
  function dismissApprovals() { try { window.__croweApproveDismiss && window.__croweApproveDismiss(); } catch { /* no sheet UI */ } }

  async function approve(spec) {
    if (typeof window.__croweApprove === "function") {
      try { return Boolean(await window.__croweApprove(spec)); } catch { /* fall through to the plain prompt */ }
    }
    return window.confirm([spec.title, spec.reason, spec.detail, spec.question].filter(Boolean).join("\n\n"));
  }
  const machineName = () => {
    if (isCloudRemote()) return "your Crowe cloud computer";
    try { return new URL(remoteBase()).hostname.split(".")[0]; } catch { return "your computer"; }
  };

  function persistenceRisk(text) {
    const s = String(text || "");
    for (const [re, why] of PERSISTENCE) if (re.test(s)) return why;
    return null;
  }
  /* A seam for scripts/test-mobile-shell.js, which drives the built bridge in a
     page and cannot reach a closure. Not on window.crowe deliberately: that
     surface is held to the desktop's shape, and this is not part of it. */
  window.__crowePersistenceRisk = persistenceRisk;

  /* The cloud computer's machine token lives 30 days. When it lapses (or the
     account's tokens were revoked) the phone still reads as paired, so every
     call came back 401 and nothing ever paired again. A cloud pairing is
     re-minted from the signed-in Crowe ID, so on a 401 the bridge pairs once
     more and repeats the call; a desktop pairing has no such path. One
     re-pair in flight at a time, at most once a minute. */
  let repairing = null, repairedAt = 0;
  async function repairCloud() {
    if (!isCloudRemote() || !config.token) return false;
    if (repairing) return repairing;
    if (Date.now() - repairedAt < 60000) return false;
    repairedAt = Date.now();
    repairing = (async () => {
      try { const r = await window.crowe.remote.pairCloud(); return Boolean(r && r.ok); }
      catch { return false; }
      finally { repairing = null; }
    })();
    return repairing;
  }
  async function machinePost(url, payload) {
    const send = () => {
      const headers = { "Content-Type": "application/json" };
      if (config.remoteToken) headers.Authorization = `Bearer ${config.remoteToken}`;
      return nativePost(url, headers, JSON.stringify(payload));
    };
    let r = await send();
    if (r && r.status === 401 && url.startsWith(CLOUD_COMPUTER + "/") && await repairCloud()) r = await send();
    return r;
  }

  async function remoteCall(path, payload, timeoutNote) {
    const base = remoteBase();
    if (!base) return { error: "No machine is paired with this phone. Settings → Remote machine." };
    let r;
    try {
      r = await machinePost(`${base}${path}`, payload);
    } catch (e) {
      /* Almost always a sleeping desktop rather than anything broken, and that
         is worth saying: the machine is only reachable while it is awake and on
         the tailnet, which is the honest limit of the whole feature. Naming it
         beats a stack trace the user cannot act on. */
      if (base === CLOUD_COMPUTER) return { error: "The Crowe cloud computer did not answer. Check the connection and try again; it wakes on the next request.", offline: true };
      return { error: `${base} did not answer. The machine may be asleep, quit, or off the tailnet.`, offline: true };
    }
    if (!r) return { error: "the remote call needs the installed app" };
    let data = null;
    try { data = JSON.parse(r.text || "null"); } catch { /* not json — reported below */ }
    if (r.status === 401) return { error: base === CLOUD_COMPUTER ? "Your cloud computer did not accept this phone. Open Settings and tap Reconnect cloud computer." : "the machine rejected this phone's token", status: 401 };
    if (r.status === 404 && path !== "/health") return { error: `the machine has no ${path} endpoint. Update the desktop companion to use shared terminals.`, status: 404 };
    if (!r.ok) return { error: (data && data.detail) || `${timeoutNote || "remote call"} failed (HTTP ${r.status})`, current: data?.current, status: r.status };
    return { ok: true, data };
  }

  // The phone terminal uses the same paired native HTTP transport. It is a
  // person typing, not the agent acting, so the agent's autonomy tier does not
  // gate it: the desktop's per-device Terminal access grant does, host side.
  window.croweMirrorTransport = {
    async call(route, body = {}) {
      await ready;
      if (!/^\/(sessions\/(list|poll|open|close|control|renew|release|input|resize)|draft\/(get|save|return))$/.test(route)) return { error: "Unknown session operation." };
      if (isCloudRemote()) return cloudTerminal.call(route, body);
      return remoteCall(route, body, "session connection");
    },
    // The cloud computer's control surface on the paired machine: the agent
    // layer (/v1/agents registry + working-session asks and stops, drawn
    // by agents.js and sessions.js), the shared session store
    // (/v1/sessions, /v1/sessions/get — sessions.js),
    // the per-user key store (/v1/secrets — keystore.js), the application
    // profile (/v1/profile — profile.js), application filling
    // (/v1/applications/fill), and the machine's own activity list (/audit,
    // the receipts the key store reads). Allowlisted to exactly those
    // routes; the machine token stays in this closure and the computer
    // checks it, the plan and the rate limit on every call.
    async machine(path, body = {}) {
      await ready;
      if (!/^(?:\/v1\/(?:agents(?:\/run|\/stop)?|sessions(?:\/get)?|secrets(?:\/list|\/delete)?|profile(?:\/get)?|applications\/fill)|\/audit)$/.test(path)) return { error: "Unknown machine operation." };
      return remoteCall(path, body, "computer call");
    },
    // phone-mirror.js reads this to drop the desktop-only parts (drafts, grants).
    cloud: () => isCloudRemote(),
    storage: store,
  };

  /* ─── The cloud terminal ───────────────────────────────────────────────────
     The Crowe cloud computer serves a real PTY over a WebSocket
     (wss://computer.crowelogic.com/v1/terminal, opened with a 60-second
     single-use ticket that the machine token buys). phone-mirror.js speaks the
     desktop companion's session protocol (list/open/poll/input/resize/close),
     so this adapter answers that protocol here, on the phone, from the socket:
     output becomes numbered events, a poll that is already caught up waits for
     the next frame (no network round trip), and a reconnect, whose first frames
     are the computer's replay of the screen, is handed over as a snapshot.
     Frames: binary = bytes, text JSON = {type:"resize"|"ready"|"exit"|"closing"}. */
  const cloudTerminal = (() => {
    const NAMES = ["term-1", "term-2", "term-3"];
    const DEVICE = "this-phone";
    const SNAP_MAX = 256 * 1024;
    const sessions = new Map();
    let generations = 0;
    const meta = (t) => ({
      id: t.id, generation: t.generation, label: t.label, cwd: "~", cols: t.cols, rows: t.rows,
      origin: "phone", openedBy: "this phone", mine: true, busy: false, held: false,
      controller: { deviceId: DEVICE, name: "this phone", lease: 1 }, draft: null,
    });
    function wake(t) { const w = t.waiters.splice(0); for (const f of w) f(); }
    function push(t, item) {
      t.seq += 1; t.events.push({ seq: t.seq, ...item });
      if (t.events.length > 2000) t.events.splice(0, t.events.length - 2000);
      if (item.type === "data") { t.screen += item.data; if (t.screen.length > SNAP_MAX) t.screen = t.screen.slice(-SNAP_MAX); }
      wake(t);
    }
    async function connect(t) {
      if (t.ws || t.closed) return;
      t.connecting = true;
      try {
        const r = await machinePost(`${CLOUD_COMPUTER}/v1/terminal/ticket`, { session: t.id, cols: t.cols, rows: t.rows });
        if (t.closed) throw new Error("The terminal session ended.");
        let data = null; try { data = JSON.parse((r && r.text) || "null"); } catch { /* below */ }
        if (!r || !r.ok || !data || !data.url) throw Object.assign(new Error((data && data.detail) || `the terminal ticket was refused (HTTP ${r ? r.status : "?"})`), { status: r && r.status });
        if (!String(data.url).startsWith("wss://computer.crowelogic.com/")) throw new Error("the cloud computer answered with an unexpected terminal address");
        const WS = window.WebSocket || (typeof WebSocket !== "undefined" ? WebSocket : null);
        if (!WS) throw new Error("this webview has no WebSocket");
        // The upgrade answers once the computer is up: a few seconds warm, up to a
        // minute or two when a sleeping computer has to be scheduled again.
        const ws = new WS(data.url);
        ws.binaryType = "arraybuffer";
        t.ws = ws; t.decoder = new TextDecoder();
        if (t.everConnected) {
          // A gap in the numbering makes the next poll take a snapshot: the
          // computer replays its buffer, so the screen is rebuilt, not doubled.
          t.seq += 1; t.events = []; t.screen = ""; t.replaying = true;
        }
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { try { ws.close(); } catch { /* gone */ } reject(new Error("the cloud terminal did not answer")); }, 120000);
          ws.onmessage = (e) => {
            if (t.closed) return;
            if (typeof e.data === "string") {
              let m = null; try { m = JSON.parse(e.data); } catch { return; }
              if (m && m.type === "ready") {
                clearTimeout(timer); t.everConnected = true; t.ready = true;
                try { ws.send(JSON.stringify({ type: "resize", cols: t.cols, rows: t.rows })); } catch { /* next resize retries */ }
                resolve();
              } else if (m && (m.type === "exit" || m.type === "closing")) {
                t.note = m.reason || (m.type === "exit" ? "the shell exited" : "the terminal closed");
                if (m.type === "exit" || /exited|no typing/.test(t.note)) t.ended = true;
              } else if (m && m.type === "error") t.note = m.message || "terminal error";
              return;
            }
            const text = t.decoder.decode(new Uint8Array(e.data), { stream: true });
            if (text) push(t, { type: "data", data: text });
          };
          ws.onclose = () => {
            clearTimeout(timer);
            t.ws = null; t.ready = false;
            if (t.ended) { t.closed = true; if (sessions.get(t.id) === t) sessions.delete(t.id); }
            wake(t);
            reject(new Error(t.note || "the cloud terminal closed"));
          };
          ws.onerror = () => { /* onclose follows and reports */ };
        });
        t.failures = 0;
      } finally { t.connecting = false; }
    }
    function current(body) {
      const t = sessions.get(String(body.sessionId || ""));
      if (!t || t.closed) return { gone: { error: "The terminal session ended. Open a new one.", status: 410 } };
      if (body.generation !== undefined && body.generation !== t.generation) return { gone: { error: "Select the current session before changing it.", status: 409 } };
      return { t };
    }
    async function ensure(t) {
      if (t.ws && t.ready) return null;
      if (t.connecting) { await new Promise((r) => setTimeout(r, 300)); return t.ws && t.ready ? null : { error: "Reconnecting to the cloud terminal.", status: 503 }; }
      if ((t.failures || 0) >= 5) return { error: t.note || "The cloud terminal is not answering. Close it and open a new one.", status: 503 };
      try { await connect(t); return null; } catch (e) { t.failures = (t.failures || 0) + 1; return { error: e.message, status: e.status || 503 }; }
    }
    async function call(route, body) {
      if (!config.remoteToken) return { error: "No machine is paired with this phone. Settings → Remote machine." };
      if (route.startsWith("/draft/")) return { error: "Drafts are a desktop feature; the cloud terminal has none.", status: 404 };
      if (route === "/sessions/list") {
        const open = [...sessions.values()].filter((t) => !t.closed);
        return { ok: true, data: { protocol: 3, deviceId: DEVICE, host: "Crowe cloud computer", device: "this phone",
          terminal: true, canOpen: open.length < NAMES.length, sessions: open.map(meta) } };
      }
      if (route === "/sessions/open") {
        const id = NAMES.find((n) => !sessions.has(n));
        if (!id) return { error: "Three cloud terminals are open. Close one first.", status: 429 };
        const t = { id, generation: `g${++generations}`, label: `Cloud ${id.slice(5)}`, cols: Number(body.cols) || 80, rows: Number(body.rows) || 24,
          seq: 0, events: [], screen: "", waiters: [], ws: null, ready: false };
        sessions.set(id, t);
        const failed = await ensure(t);
        if (failed) { if (sessions.get(id) === t) sessions.delete(id); return failed; }
        return { ok: true, data: meta(t) };
      }
      const { t, gone } = current(body);
      if (gone) return gone;
      if (route === "/sessions/poll") {
        const failed = await ensure(t);
        if (failed) return failed;
        const after = Number(body.after);
        const first = t.events.length ? t.events[0].seq : t.seq + 1;
        let snapshot = !Number.isInteger(after) || after < first - 1 || after > t.seq;
        if (!snapshot && after === t.seq && Number(body.wait) > 0) {
          await new Promise((r) => { const timer = setTimeout(r, Math.min(8000, Number(body.wait))); t.waiters.push(() => { clearTimeout(timer); r(); }); });
          if (t.closed) return { error: "The terminal session ended. Open a new one.", status: 410 };
          // A reconnect during the wait opened a gap; the client must resync.
          snapshot = after < (t.events.length ? t.events[0].seq : t.seq + 1) - 1;
        }
        return { ok: true, data: { ...meta(t), seq: t.seq, snapshot: snapshot ? t.screen : null, events: snapshot ? [] : t.events.filter((e) => e.seq > after) } };
      }
      if (route === "/sessions/control" || route === "/sessions/renew" || route === "/sessions/release") return { ok: true, data: meta(t) };
      if (route === "/sessions/input") {
        const failed = await ensure(t);
        if (failed) return failed;
        try { t.ws.send(new TextEncoder().encode(String(body.data ?? ""))); } catch { return { error: "The cloud terminal dropped. Reconnecting.", status: 503 }; }
        return { ok: true, data: meta(t) };
      }
      if (route === "/sessions/resize") {
        const cols = Math.max(20, Math.min(300, Math.floor(Number(body.cols) || 0)));
        const rows = Math.max(5, Math.min(120, Math.floor(Number(body.rows) || 0)));
        if (!cols || !rows) return { error: "bad size", status: 400 };
        t.cols = cols; t.rows = rows;
        if (t.ws && t.ready) { try { t.ws.send(JSON.stringify({ type: "resize", cols, rows })); } catch { /* sent again after reconnect */ } }
        push(t, { type: "resize", cols, rows });
        return { ok: true, data: meta(t) };
      }
      if (route === "/sessions/close") {
        t.closed = true; t.ended = true; sessions.delete(t.id);
        // Stop what is running and leave the shell, so closing really ends it.
        try { if (t.ws && t.ready) t.ws.send(new TextEncoder().encode("\u0003exit\r")); } catch { /* closing anyway */ }
        const ws = t.ws; setTimeout(() => { try { ws && ws.close(); } catch { /* gone */ } }, 300);
        wake(t);
        return { ok: true, data: { ok: true } };
      }
      return { error: "Unknown session operation.", status: 404 };
    }
    function detach() {
      for (const t of sessions.values()) {
        t.closed = true;
        try { t.ws?.close(); } catch { /* already disconnected */ }
        wake(t);
      }
      sessions.clear();
    }
    return { call, detach };
  })();

  /* Pairing by link, which is how a person who is not the author of this app
     will ever do it. Typing a tailnet address and a 48-character token on a
     phone keyboard is not a setup flow; scanning a code the desktop shows is.
     The desktop puts com.crowelogic.mobile://pair?url=…&token=… into a QR, the
     camera opens it, and this handler receives it.

     It asks first, every time. A custom scheme is not a private channel — any
     web page the user visits can navigate to one, so a link alone must never
     be enough to repoint a phone at someone else's machine. An attacker who
     could do that silently would not gain a shell, but they would receive
     every command the user asked for and get to answer with whatever they
     liked. One confirmation, naming the host, closes that. */
  let takingIntent = false;
  async function takePendingIntent() {
    if (takingIntent) return null;
    takingIntent = true;
    try {
      const note = await store.get("intent");
      if (!note || typeof note !== "object" || !note.kind) return null;
      await store.remove("intent");
      // Notes older than ten minutes are stale: the phone was opened for some
      // other reason since, and running an old question now would surprise.
      if (note.at && Date.now() - Number(note.at) > 10 * 60 * 1000) return null;
      try { window.dispatchEvent(new CustomEvent("crowe:intent", { detail: { kind: String(note.kind), text: String(note.text || "") } })); } catch { /* no window in tests */ }
      return note;
    } finally { takingIntent = false; }
  }
  /* Where a pairing may point. The token rides every request as a bearer header
     and the requests are shell commands, so cleartext is allowed only where the
     network itself is private: the tailnet (WireGuard underneath), the LAN, and
     .local. Anything else must be https. Parsed with URL rather than a regex so
     "http://100.64.0.1@evil.example" is judged by its real host, and the host
     — not the raw string — is what the confirm shows. */
  function pairAddress(raw) {
    let u;
    try { u = new URL(String(raw || "").trim()); } catch { return { error: "that is not a web address" }; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "the address needs http:// or https://" };
    if (u.username || u.password) return { error: "a pairing address cannot carry a user name" };
    const host = u.hostname.toLowerCase();
    const ip = host.split(".").map(Number);
    const v4 = ip.length === 4 && ip.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
    const privateNet = host.endsWith(".ts.net") || host.endsWith(".local") || host === "localhost" ||
      (v4 && (ip[0] === 10 || ip[0] === 127 || (ip[0] === 192 && ip[1] === 168) ||
              (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127)));
    if (u.protocol === "http:" && !privateNet) {
      return { error: `${host} is on the open internet, so pairing needs https. Tailscale and home-network addresses may use http.` };
    }
    return { url: `${u.protocol}//${u.host}`, host: u.host };
  }
  window.__crowePairAddress = pairAddress;

  function pairFromUrl(rawUrl) {
    const url = String(rawUrl || "");
    if (!/^com\.crowelogic\.mobile:\/\/pair\b/i.test(url)) return false;
    let host = "", token = "";
    try {
      const q = new URLSearchParams(url.slice(url.indexOf("?") + 1));
      host = String(q.get("url") || "").trim().replace(/\/$/, "");
      token = String(q.get("token") || "");
    } catch { return false; }
    const where = pairAddress(host);
    (async () => {
      await ready;
      if (where.error) { window.alert(`This pairing code was not used: ${where.error}`); return; }
      host = where.url;
      const ok = await approve({
        kind: "pair", title: `Pair with ${where.host}?`,
        reason: "This phone will be able to read files, write files and run commands there, as far as the tier you choose allows. The computer can revoke it at any time.",
        detail: where.url, question: "Only continue if you started this from your own computer.",
        confirm: "Pair this phone",
      });
      if (!ok) return;
      await saveConfig({ remoteUrl: host, remoteToken: token });
      announceRemote();
      const s = await remoteStatus();
      window.alert(s.reachable ? `Paired with ${host}.` : `Saved ${host}, but it did not answer${s.error ? `: ${s.error}` : "."}`);
    })();
    return true;
  }

  /* Registered once for the life of the app, not inside signIn — that listener
     exists only while a sign-in is in flight. Both run on every appUrlOpen and
     each ignores what is not addressed to it.

     getLaunchUrl covers the cold start: a phone that was not already running
     when the link was opened never sees an appUrlOpen event, it just launches
     with the URL attached. Handling only the warm case is why deep links work
     when you test them and fail for the person who installed the app. */
  (() => {
    const App = plugin("App");
    if (!App) return;
    Promise.resolve(App.addListener("appUrlOpen", (e) => { pairFromUrl(e && e.url); }));
    /* Siri and Shortcuts. The App Intents in CroweIntents.swift open the app and
       leave a note under the Preferences key `intent` ({kind, text, at}); it is
       read and cleared here on launch and on every return to the foreground,
       then handed to the UI as a crowe:intent event. Two readers race on a cold
       start (this one and the appStateChange below), so the read is a take. */
    Promise.resolve(App.addListener("appStateChange", (st) => {
      if (!(st && st.isActive)) return;
      takePendingIntent();
      /* Back from Stripe. The webhook on the control plane stamps the tier on the
         account when payment lands; a refreshed token carries it. Once per
         opened checkout, and only within an hour of opening it, so an app that
         merely changed windows does not hit the token endpoint every time. */
      if (checkoutOpenedAt && Date.now() - checkoutOpenedAt < 3600e3) {
        checkoutOpenedAt = 0;
        refreshToken().then(() => {
          const u = currentUser();
          const tier = u ? String(u.tier || "") : "";
          try { window.dispatchEvent(new CustomEvent("crowe:plan", { detail: { tier, paid: PAID_TIERS.includes(tier.toLowerCase()) } })); } catch { /* no window */ }
        }).catch(() => {});
      }
    })).catch(() => {});
    ready.then(() => takePendingIntent()).catch(() => {});
    if (App.getLaunchUrl) {
      Promise.resolve(App.getLaunchUrl()).then((r) => { if (r && r.url) pairFromUrl(r.url); }).catch(() => {});
    }
  })();


  // Told to the page, not just stored: the tier strip and the placeholders are
  // drawn from whether a machine is paired, and a pairing can land at any
  // moment from a deep link the user scanned seconds ago.
  function announceRemote() {
    try { window.dispatchEvent(new CustomEvent("crowe:remote", { detail: { configured: remoteConfigured(), host: remoteBase() } })); }
    catch { /* no CustomEvent in some webviews; the next launch picks it up */ }
  }

  async function remoteStatus() {
    const base = remoteBase();
    if (!base) return { configured: false };
    const headers = {};
    if (config.remoteToken) headers.Authorization = `Bearer ${config.remoteToken}`;
    try {
      const res = await CapHttp.request({ url: `${base}/health`, method: "GET", headers, responseType: "text", connectTimeout: 6000, readTimeout: 6000 });
      const alive = res.status >= 200 && res.status < 300;
      return { configured: true, host: base, reachable: alive, status: res.status };
    } catch (e) {
      return { configured: true, host: base, reachable: false, error: String(e).slice(0, 140) };
    }
  }

  // ─── Crowe ID ──────────────────────────────────────────────────────────────
  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  function decodeJwt(t) {
    try {
      const part = String(t).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(decodeURIComponent(escape(atob(part))));
    // A reminder that is tapped opens Home on the lot it named.
    const LN0 = plugin("LocalNotifications");
    if (LN0) {
      Promise.resolve(LN0.addListener("localNotificationActionPerformed", (n) => {
        const lot = (n && n.notification && n.notification.extra && n.notification.extra.lot) || "";
        try { window.dispatchEvent(new CustomEvent("crowe:intent", { detail: { kind: "home", text: String(lot) } })); } catch { /* no window in tests */ }
      })).catch(() => {});
    }
    } catch { return {}; }
  }
  // Every slug the catalog sells. Same list as main.js and web-bridge.js, and
  // scripts/test-plan.js compares all three: a shorter list here would tell a
  // paying account it is free.
  const PAID_TIERS = ["byok", "personal", "pro", "team", "max", "scale", "studio", "business", "enterprise"];
  // The estate's one ladder. Same Worker as main.js and web-bridge.js.
  const CHECKOUT_URL = "https://crowe-checkout.yellow-block-3adc.workers.dev";
  /* Whether this install may send a buyer out to the web. The United States
     App Store storefront may, since the May 2025 Epic v. Apple order; no other
     storefront is claimed here, and Android is not, because Play's billing
     rules are Google's own and a wrong answer is a rejection or a pulled
     listing. The storefront comes from StoreKit through CroweStore, never from
     the locale: an en-US phone can buy from any storefront. No plugin, no
     storefront, or an error all answer no, so a doubtful install refuses
     rather than sells. The UI asks this before it draws any upgrade button or
     web price, not only on tap. */
  async function externalPurchaseAllowed() {
    if (!(CAP && CAP.getPlatform && CAP.getPlatform() === "ios")) return false;
    const store = plugin("CroweStore");
    if (!store || !store.storefront) return false;
    try {
      const r = await store.storefront();
      return String((r && r.countryCode) || "").toUpperCase() === "USA";
    } catch { return false; }
  }
  // Set when Stripe was opened in the browser; the next return to the
  // foreground refreshes the token so a paid tier shows without a sign-out.
  let checkoutOpenedAt = 0;
  function currentUser() {
    if (!config.token) return null;
    const p = decodeJwt(config.token);
    return { email: p.email || p.preferred_username || "", name: p.name || p.given_name || "",
             tier: p.crowe_tier || p.tier || "", exp: p.exp || 0 };
  }
  // Native first on a device, and deliberately WITHOUT the try-fetch-then-fall-
  // back-to-native pattern the gateway calls use. Everything redeemed here is
  // single use: an authorization code, or a refresh token Keycloak rotates.
  //
  // A form-encoded POST is a CORS "simple request", so there is no preflight to
  // stop it. Cross-origin from capacitor://localhost the request IS delivered,
  // Keycloak spends the code, and only then does the browser withhold the
  // response for want of an Access-Control-Allow-Origin header. fetch rejects,
  // the fallback replays a code that no longer exists, and Crowe ID answers
  // "Code not valid" — a sign-in that fails at the last step having already
  // succeeded at the server. The same trap the refresh lock below describes.
  //
  // So: if the native stack is there, use it and only it. fetch is for `npm run
  // serve` in a desktop browser, where there is no CapacitorHttp to call.
  async function tokenRequest(params) {
    const body = new URLSearchParams(params).toString();
    const url = `${CROWE_ID}/protocol/openid-connect/token`;
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    if (CapHttp) {
      try {
        const r = await nativePost(url, headers, body);
        if (!r) return { error: "sign-in could not reach Crowe ID" };
        try { return JSON.parse(r.text || "{}"); } catch { return { error: `HTTP ${r.status}` }; }
      } catch (e) {
        return { error: String(e).slice(0, 200) };
      }
    }
    try {
      const r = await fetch(url, { method: "POST", headers, body });
      return JSON.parse(await r.text() || "{}");
    } catch (e) {
      return { error: String(e).slice(0, 200) };
    }
  }
  let refreshing = null, authGeneration = 0;
  async function refreshToken() {
    if (!config.refreshToken) return null;
    // One refresh in flight at a time. Two 401s landing together used to send
    // two refreshes, and the second one redeemed a rotated token that the first
    // had already spent — signing the user out mid-turn.
    if (refreshing) return refreshing;
    const generation = authGeneration, refresh = config.refreshToken;
    const attempt = (async () => {
      const d = await tokenRequest({ grant_type: "refresh_token", client_id: CROWE_ID_CLIENT, refresh_token: refresh });
      if (d && d.access_token && generation === authGeneration && config.refreshToken === refresh) {
        await saveConfig({ token: d.access_token, refreshToken: d.refresh_token || config.refreshToken });
        return d.access_token;
      }
      return null;
    })();
    refreshing = attempt;
    try { return await attempt; } finally { if (refreshing === attempt) refreshing = null; }
  }

  async function signIn() {
    await ready;
    const generation = authGeneration;
    const App = plugin("App"), Browser = plugin("Browser");
    if (!NATIVE || !App || !Browser) {
      return { error: "Sign-in needs the installed app. In a browser, paste a Crowe ID token in Settings." };
    }
    if (!(window.crypto && window.crypto.subtle)) return { error: "This webview has no WebCrypto, so PKCE cannot be used." };

    const verifier = b64url(window.crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const state = b64url(window.crypto.getRandomValues(new Uint8Array(16)));
    const redirect = config.authRedirect || DEFAULT_REDIRECT;

    return new Promise((resolve) => {
      let settled = false, handle = null, timer = null;
      const finish = async (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { if (handle) handle.remove(); } catch { /* listener already gone */ }
        try { await Browser.close(); } catch { /* the user may have closed it themselves */ }
        resolve(value);
      };
      // Promise.resolve, not .then() on the return value. The JS packages
      // resolve a handle from addListener, but window.Capacitor.Plugins is the
      // bridge the native side injects, and its proxy returns the handle
      // synchronously. Calling .then() on it throws a TypeError inside this
      // executor, which rejects sign-in before Browser.open is ever reached —
      // the browser simply never appears. Promise.resolve takes both shapes.
      Promise.resolve(App.addListener("appUrlOpen", async ({ url }) => {
        if (!url || url.indexOf(redirect) !== 0) return;    // some other deep link
        let params;
        try { params = new URL(url).searchParams; } catch { return finish({ error: "sign-in returned an unreadable URL" }); }
        const code = params.get("code");
        if (params.get("state") !== state) return finish({ error: "sign-in was cancelled" });
        if (!code) return finish({ error: params.get("error_description") || params.get("error") || "sign-in was cancelled" });
        const d = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirect,
                                       client_id: CROWE_ID_CLIENT, code_verifier: verifier });
        if (generation !== authGeneration) return finish({ error: "Sign-in was cancelled by sign-out." });
        if (d && d.access_token) {
          await saveConfig({ token: d.access_token, refreshToken: d.refresh_token || "" });
          fetchCatalog();
          return finish({ ok: true, user: currentUser() });
        }
        return finish({ error: (d && (d.error_description || d.error)) || "token exchange failed" });
      })).then((h) => { handle = h; if (settled) try { h.remove(); } catch { /* raced with finish */ } });

      const authUrl = `${CROWE_ID}/protocol/openid-connect/auth?` + new URLSearchParams({
        client_id: CROWE_ID_CLIENT, response_type: "code", scope: "openid profile email offline_access",
        redirect_uri: redirect, state, code_challenge: challenge, code_challenge_method: "S256",
      }).toString();
      Browser.open({ url: authUrl, presentationStyle: "popover" }).catch((e) => finish({ error: String(e).slice(0, 160) }));
      timer = setTimeout(() => finish({ error: "sign-in timed out" }), 300000);
    });
  }

  async function licensedFetch(route, method = "GET") {
    await ready;
    if (!config.token) return { status: 401, data: null };
    const call = async () => {
      const url = `${base()}${route}`;
      const headers = { Authorization: `Bearer ${config.token}` };
      try {
        const r = await fetch(url, { method, headers, signal: AbortSignal.timeout(10000) });
        return { status: r.status, text: await r.text() };
      } catch (e) {
        if (!corsBlocked(e) || !CapHttp) throw e;
        const r = await CapHttp.request({ url, method, headers, responseType: "text", connectTimeout: 5000, readTimeout: 10000 });
        return { status: r.status, text: typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? "") };
      }
    };
    try {
      let res = await call();
      if (res.status === 401 && await refreshToken()) res = await call();
      let data = null; try { data = res.text ? JSON.parse(res.text) : null; } catch { data = null; }
      return { status: res.status, data };
    } catch { return { status: 0, data: null }; }
  }

  /* Authority gates: questions a run on the person's computer is asking, relayed
     through gates.crowelogic.com (contract v1). The bearer is the Crowe ID access
     token, so this phone and that computer see the same gates only when they are
     signed in as the same person. Native HTTP first, so CORS never stands in the
     way, with one 401 refresh like licensedFetch. Nothing here throws: a relay
     that cannot be reached is {ok:false, status:0}, and the Home card says so. */
  const GATES_DEFAULT = "https://gates.crowelogic.com";
  function gatesBase() {
    try {
      const u = new URL(String(config.gatesUrl || "").trim());
      const loopback = /^(127\.0\.0\.1|localhost)$/.test(u.hostname);
      if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return u.origin + u.pathname.replace(/\/+$/, "");
    } catch { /* default */ }
    return GATES_DEFAULT;
  }
  async function gatesCall(method, route, payload) {
    await ready;
    if (!config.token) return { status: 401, data: null };
    const call = async () => {
      const url = `${gatesBase()}${route}`;
      const headers = { Authorization: `Bearer ${config.token}` };
      const data = payload ? JSON.stringify(payload) : undefined;
      if (data) headers["Content-Type"] = "application/json";
      if (CapHttp) {
        const r = await CapHttp.request({ url, method, headers, data, responseType: "text" });
        return { status: r.status, text: typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? "") };
      }
      const r = await fetch(url, { method, headers, body: data });
      return { status: r.status, text: await r.text() };
    };
    try {
      let res = await call();
      if (res.status === 401 && await refreshToken()) res = await call();
      let data = null; try { data = res.text ? JSON.parse(res.text) : null; } catch { data = null; }
      return { status: res.status, data };
    } catch { return { status: 0, data: null }; }
  }

  async function licenseStatus() {
    await ready;
    if (!currentUser()) return { authenticated: false, workspaces: [], selectedWorkspaceId: "" };
    const result = await licensedFetch("/api/workspaces");
    if (result.status >= 400 || !Array.isArray(result.data)) {
      return { authenticated: true, workspaces: [], selectedWorkspaceId: "",
               error: result.status ? `License service returned HTTP ${result.status}` : "License service could not be reached" };
    }
    const workspaces = await Promise.all(result.data.map(async (workspace) => {
      const [entitlement, usage] = await Promise.all([
        licensedFetch(`/api/workspaces/${encodeURIComponent(workspace.id)}/entitlements/agents`),
        licensedFetch(`/api/workspaces/${encodeURIComponent(workspace.id)}/usage`),
      ]);
      return { ...workspace, agents: entitlement.status < 400 ? entitlement.data : { allowed: false },
               usage: usage.status < 400 ? usage.data : null };
    }));
    const configured = config.licenseWorkspaceId;
    const selectedWorkspaceId = workspaces.some((w) => w.id === configured) ? configured : (workspaces[0]?.id || "");
    return { authenticated: true, workspaces, selectedWorkspaceId };
  }

  // A licensed agent is one the Agent Fleet launches against a paid workspace,
  // and main.js refuses to start one without an entitlement. The check has to
  // live on this side of the call too: leaving it out would make the phone the
  // one client that runs them unlicensed.
  async function requireAgentEntitlement(workspaceId) {
    const status = await licenseStatus();
    const id = workspaceId || status.selectedWorkspaceId;
    const workspace = status.workspaces.find((item) => item.id === id);
    return workspace?.agents?.allowed
      ? { ok: true, workspace }
      : { ok: false, error: status.authenticated ? "An active Crowe Agents entitlement is required" : "Sign in with Crowe ID to use licensed agents" };
  }

  // ─── Gateway ───────────────────────────────────────────────────────────────
  /* One place that turns OpenAI chunk frames into a finished reply. The
     streamed fetch path feeds it line by line; the native fallback feeds it a
     whole body when the gateway streamed at a transport that cannot. An
     `error` object on a frame is the gateway saying the upstream failed after
     the headers were out, and it is surfaced as an error, not as an answer. */
  function sseAccumulator(useModel, onDelta) {
    let content = "", usage = {}, gotModel = "", gatewayError = null, completed = false;
    const toolCalls = [];
    const handle = (payload) => {
      if (payload === "[DONE]") { completed = true; return; }
      if (!payload) return;
      let d; try { d = JSON.parse(payload); } catch { gatewayError = "The response contained an unreadable stream frame."; return; }
      if (d && d.error) { gatewayError = d.error.type ? `${d.error.type}: ${d.error.message || ""}`.trim() : String(d.error.message || d.error); return; }
      const delta = (d.choices && d.choices[0] && d.choices[0].delta) || d.delta || d;
      const chunk = typeof delta.content === "string" ? delta.content : "";
      if (chunk) { content += chunk; if (onDelta) onDelta(chunk); }
      for (const t of delta.tool_calls || []) {
        const i = Number.isInteger(t.index) ? t.index : toolCalls.length;
        const cur = toolCalls[i] || (toolCalls[i] = { id: "", type: "function", function: { name: "", arguments: "" } });
        if (t.id) cur.id = t.id;
        if (t.function?.name) cur.function.name = t.function.name;
        if (t.function?.arguments) cur.function.arguments += t.function.arguments;
      }
      if (d.usage) usage = d.usage;
      if (d.model) gotModel = d.model;
    };
    return {
      handle,
      feedText(text) { for (const raw of String(text || "").split("\n")) { const line = raw.trim(); if (line.startsWith("data:")) handle(line.slice(5).trim()); } },
      get content() { return content; },
      get error() { return gatewayError || (!completed ? "The response ended before completion. Try again." : null); },
      result() { return { content, tool_calls: toolCalls.filter(Boolean), model: gotModel || useModel, reportedModel: gotModel, usage }; },
    };
  }
  async function gatewayChat(messages, tools, signal, model, onDelta, _retried) {
    await ready;
    if (!config.token) return { error: 'Not signed in. Tap "Sign in with Crowe ID" to continue.' };
    const useModel = model || config.model;
    const t0 = Date.now();
    const url = `${base()}/api/gateway/chat`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` };
    const body = JSON.stringify({ model: useModel, messages, tools: tools || undefined, stream: onDelta ? true : undefined });
    const done = (data, streamed) => ({
      content: data.content || "", tool_calls: data.tool_calls || [], model: data.model || useModel, reportedModel: data.reportedModel ?? data.model ?? "",
      usage: data.usage || {}, elapsedMs: Date.now() - t0, streamed,
    });

    let resp;
    diag("net:fetch", { model: useModel, stream: Boolean(onDelta), bytes: body.length, images: (body.match(/"type":"image_url"/g) || []).length });
    try {
      resp = await fetch(url, { method: "POST", headers, body, signal });
    } catch (e) {
      diag("net:fetch-threw", { name: e && e.name, message: String(e && e.message || e).slice(0, 200), cors: corsBlocked(e) });
      if (e && e.name === "AbortError") return { error: "stopped", aborted: true };
      if (!corsBlocked(e)) return { error: `gateway unreachable: ${String(e).slice(0, 200)}` };
      // The native transport hands back one finished body, so it must not ask
      // the gateway to stream: since control plane 0.2.17 the gateway honours
      // stream:true, and an event stream read as JSON is an empty answer.
      const nativeBody = JSON.parse(body); delete nativeBody.stream;
      const r = await nativePost(url, headers, nativeBody);
      diag("net:native", r ? { status: r.status, bytes: String(r.text || "").length } : "no native transport");
      if (!r) return { error: `gateway unreachable: ${String(e).slice(0, 200)}` };
      if (r.status === 401 && !_retried && await refreshToken()) return gatewayChat(messages, tools, signal, model, onDelta, true);
      let data;
      try { data = JSON.parse(r.text); }
      catch {
        if (/^\s*data:/m.test(String(r.text || ""))) {
          const acc = sseAccumulator(useModel, null); acc.feedText(r.text);
          if (acc.error) return { ...acc.result(), error: `HTTP ${r.status}: ${acc.error}`.slice(0, 400) };
          data = acc.result();
        } else data = { detail: r.text };
      }
      if (!r.ok) return { error: `HTTP ${r.status}: ${data.detail || r.text}`.slice(0, 400) };
      return done(data, 0);
    }

    diag("net:response", { status: resp.status, type: String(resp.headers.get("content-type") || "").slice(0, 40), ms: Date.now() - t0 });
    if (resp.status === 401 && !_retried && await refreshToken()) return gatewayChat(messages, tools, signal, model, onDelta, true);

    // Streaming is decided by the response, not the request — same contract as
    // main.js, so a gateway build that answers JSON to stream:true still works.
    if (resp.ok && onDelta && String(resp.headers.get("content-type") || "").includes("text/event-stream") && resp.body) {
      const acc = sseAccumulator(useModel, onDelta);
      let buf = "";
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { done: eof, value } = await reader.read();
          if (eof) { buf += dec.decode(); acc.feedText(buf); break; }
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (line.startsWith("data:")) acc.handle(line.slice(5).trim());
          }
        }
      } catch (e) {
        diag("net:stream-broke", { name: e && e.name, message: String(e && e.message || e).slice(0, 160), got: acc.content.length });
        if (e && e.name === "AbortError") return { ...acc.result(), error: "stopped", aborted: true, streamed: acc.content.length };
        return { ...acc.result(), error: `stream broke: ${String(e).slice(0, 160)}`, streamed: acc.content.length };
      }
      diag("net:stream-end", { chars: acc.content.length, error: acc.error || "", ms: Date.now() - t0 });
      if (acc.error) return { ...acc.result(), error: `gateway: ${acc.error}`.slice(0, 400), streamed: acc.content.length };
      return { ...acc.result(), elapsedMs: Date.now() - t0, streamed: acc.content.length };
    }

    const text = await resp.text();
    let data; try { data = JSON.parse(text); } catch { data = { detail: text }; }
    if (!resp.ok) return { error: `HTTP ${resp.status}: ${data.detail || text}`.slice(0, 400) };
    return done(data, 0);
  }

  let catalogCache = { models: [], at: 0 };
  async function fetchCatalog() {
    await ready;
    const url = `${base()}/api/gateway/catalog`;
    try {
      let text;
      try { text = await (await fetch(url)).text(); }
      catch (e) {
        if (!corsBlocked(e) || !CapHttp) throw e;
        const r = await CapHttp.request({ url, method: "GET", responseType: "text" });
        text = typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? "");
      }
      const data = JSON.parse(text);
      if (data && Array.isArray(data.models)) {
        catalogCache = { models: data.models, at: Date.now() };
        store.set("catalog", catalogCache);
      }
    } catch { /* keep the last good catalog; routing falls back to the default model */ }
  }

  // ─── Routing ───────────────────────────────────────────────────────────────
  /* Copied from harness.js rather than imported: the harness is Node — fs, and
     child_process at the top of the file — so it cannot be loaded in here at
     all. The copy is the cost of that, and test-mobile-bridge.js pays it down
     by comparing these regexes against the harness's source, so a role added
     over there fails the build until it is added over here. Route the same way
     or the phone quietly asks a different expert than the desktop does. */
  const ROLE_MATCH = [
    { role: "cultivation", match: /\b(cultivat\w*|mycolog\w*|substrate|myceli\w*|grow(?:er|ing)?|inocula\w*|fruit(?:ing)?|spawn|agar|petri|contaminat\w*|harvest|strain|mushroom|coloniz\w*|sterili[sz]\w*)\b/i },
    { role: "coding", match: /\b(refactor\w*|implement|debug\w*|stack ?trace|compile|pytest|unit test|API endpoint|migration|typescript|rust|golang)\b/i },
    { role: "reasoning", match: /\b(architect\w*|redesign|prove|reason through|algorithm\w*|optimi[sz]e|trade-?off|concurren\w*|race condition|root cause|complexity)\b/i },
    { role: "long-context", match: /\b(summari[sz]e (?:this|the (?:whole|entire))|entire (?:repo|codebase|document|file)|long document|across all files)\b/i },
  ];
  const ROUTED_ROLES = ["cultivation", "coding", "reasoning", "long-context"];
  const BRIDGE_ROLE_MODEL = { cultivation: "crowelm-grower", reasoning: "GPT-5.6-Sol" };
  const classifyRole = (text) => (ROLE_MATCH.find((r) => r.match.test(text)) || { role: "default" }).role;
  function catalogModelForRole(role) {
    const m = catalogCache.models.find((x) => x && x.featured && x.available !== false
      && x.gateway_tool_calling !== false && x.role === role);
    return m ? m.model : null;
  }
  // ─── Plan gate ─────────────────────────────────────────────────────────────
  // Same mirror as harness.js: the gateway admits a model when the account's
  // plan ranks at or above the catalog's `min_plan`, and a token with no tier
  // claim is the free plan. Route a free account to the free model up front;
  // keep the 403 handler for the day the mirror is stale.
  const PLAN_RANK = { "free-anonymous": -1, free: -1, byok: 0, personal: 1, pro: 2, team: 3, max: 4, scale: 5, studio: 6, business: 7, enterprise: 8 };
  const PLAN_ALIASES = { developer: "personal", lab: "team" };
  const TIER_PLAN = { free: "free", pro: "pro", studio: "team", enterprise: "enterprise", byok: "byok", personal: "personal", team: "team", max: "max", admin: "enterprise" };
  const FREE_MODEL = "crowelm-flash";
  // Photos go here, whatever the words routed to. Same id the catalog serves.
  const VISION_MODEL = "crowelm-vision";
  const PHOTO_DEFAULT_ASK = "Describe this photo and explain the details relevant to my question.";
  const VISION_BRIEF = [
    "Describe what is actually visible in the attached photo. Follow the user's question, not an assumed industry or task.",
    "Distinguish observation from inference, state uncertainty, and do not invent text or details that are not legible.",
    'Begin with exactly one line REGIONS: [{"label":"...","x":0.1,"y":0.2,"w":0.3,"h":0.2}] naming up to four relevant areas.',
    "Coordinates are fractions of image dimensions from the top left. Follow with a blank line and the answer; do not mention the display data.",
  ].join("\n");
  /* The REGIONS line is display data, not prose. It is lifted out of the
     stream before the transcript sees a character of it and handed to the UI
     as its own event, so the phone can draw what the model examined while the
     rest of the answer is still arriving. */
  const REGIONS_RE = /^\s*REGIONS:\s*(\[[\s\S]*?\])[ \t]*\r?\n?/;
  const REASONING_RE = /^\s*(?:NOTES|REASONING):\s*([^\n]*)\r?\n?/;
  const clamp01 = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0; };
  function parseRegions(json) {
    try {
      const a = JSON.parse(json);
      if (!Array.isArray(a)) return null;
      const out = a.filter((r) => r && typeof r.label === "string").slice(0, 6)
        .map((r) => ({ label: r.label.trim().slice(0, 60), x: clamp01(r.x), y: clamp01(r.y), w: clamp01(r.w), h: clamp01(r.h) }))
        .filter((r) => r.label && r.w > 0 && r.h > 0);
      return out.length ? out : null;
    } catch { return null; }
  }
  function stripRegions(text) {
    const m = REGIONS_RE.exec(text || "");
    if (!m) return { text: text || "", regions: null, reasoning: null, had: false };
    let rest = (text || "").slice(m[0].length).replace(/^[ \t]*\r?\n/, "");
    let reasoning = null;
    const r = REASONING_RE.exec(rest);
    if (r) { reasoning = r[1].trim().slice(0, 900) || null; rest = rest.slice(r[0].length).replace(/^[ \t]*\r?\n/, ""); }
    return { text: rest, regions: parseRegions(m[1]), reasoning, had: true };
  }
  function regionsFilter(onRegions, onDelta, onReasoning) {
    let buf = "", decided = false, swallow = false;
    const decide = () => {
      decided = true;
      const sr = stripRegions(buf);
      if (sr.regions) onRegions(sr.regions);
      if (sr.reasoning && onReasoning) onReasoning(sr.reasoning);
      let rest = sr.had ? sr.text : buf;
      buf = "";
      // The blank line after the map may land in a later chunk; drop leading
      // whitespace until the prose starts, and only when a map was taken out.
      if (sr.had) { rest = rest.replace(/^\s+/, ""); swallow = rest === ""; }
      if (rest) onDelta(rest);
    };
    return {
      delta(chunk) {
        if (decided) {
          if (swallow) { chunk = chunk.replace(/^\s+/, ""); if (!chunk) return; swallow = false; }
          onDelta(chunk); return;
        }
        buf += chunk;
        const head = buf.replace(/^\s+/, "");
        // Hold only while the text could still be the REGIONS line: an
        // unfinished prefix of the keyword, or the line itself before its newline.
        const couldBe = head === "" || "REGIONS:".startsWith(head.slice(0, 8)) || /^REGIONS:/.test(head);
        if (!couldBe || buf.length > 2000) { decide(); return; }
        if (/^REGIONS:/.test(head) && /\n/.test(head)) {
          // Past the map. If a REASONING line follows (owner accounts), wait for
          // its newline too; otherwise the answer has started and we decide now.
          const after = head.replace(REGIONS_RE, "").replace(/^\s+/, "");
          if (after === "" || "NOTES:".startsWith(after.slice(0, 6)) || "REASONING:".startsWith(after.slice(0, 10))) { if (buf.length > 2000) decide(); return; }
          if (/^(?:NOTES|REASONING):/.test(after) && !/\n/.test(after)) return;
          decide();
        }
      },
      flush() { if (!decided) decide(); },
    };
  }
  /* The owner account sees the model's stated reasoning under a vision scan;
     nobody else is asked for it, so nobody else can receive it. */
  const OWNER_EMAILS = new Set(["michael@crowelogic.com", "mike@southwestmushrooms.com"]);
  const isOwner = () => { const u = currentUser(); return Boolean(u && OWNER_EMAILS.has(String(u.email || "").trim().toLowerCase())); };
  /* Wire word: NOTES, not REASONING. Asked for a "REASONING:" line, CroweLM
     Vision returns an empty completion (0 tokens, finish stop; measured
     2026-09-10 against the live model with the same photo); asked for NOTES in
     the same shape it answers in full. The UI still calls the fold Reasoning. */
  const VISION_REASONING_BRIEF = [
    "After the REGIONS line and before the answer, add exactly one line NOTES: followed by two or three sentences an inspector",
    "would write in the margin: what in the photo carried the most weight, what was ruled out and why, and where the photo alone",
    "leaves doubt. Then a blank line, then the answer.",
  ].join("\n");
  const PLAN_GATE_RE = /HTTP 403: Model '([^']+)' requires (\S+) plan or higher/i;
  function planRank(plan) {
    const key = String(plan || "").trim().toLowerCase();
    const canonical = PLAN_ALIASES[key] || key;
    return canonical in PLAN_RANK ? PLAN_RANK[canonical] : -1;
  }
  function sessionPlan() {
    const u = currentUser();
    if (!u) return null;
    return TIER_PLAN[String(u.tier || "").trim().toLowerCase()] || "free";
  }
  function freeModel() {
    const m = (catalogCache.models || []).find((x) => x && x.model && planRank(x.min_plan) < 0);
    return m ? m.model : FREE_MODEL;
  }
  function minPlanFor(model) {
    const m = (catalogCache.models || []).find((x) => x && x.model === model);
    return m && m.min_plan ? m.min_plan : null;
  }
  function planBlocks(model) {
    const plan = sessionPlan();
    if (plan === null) return false;
    const floor = minPlanFor(model);
    return Boolean(floor) && planRank(plan) < planRank(floor);
  }
  function planGateOf(err) {
    const m = PLAN_GATE_RE.exec(String(err || ""));
    return m ? { model: m[1], required: m[2] } : null;
  }
  function planNotice(free, required) {
    return `This Crowe ID has no plan that includes the routed model, so ${free} is answering. The full CroweLM tiers need a ${required || "personal"} plan or higher.`;
  }
  function routeTurn(messages, pin) {
    const dflt = config.model || "crowelm";
    const last = [...(messages || [])].reverse().find((m) => m && m.role === "user");
    const role = pin && pin !== "default" ? pin : classifyRole(String((last && last.content) || ""));
    let route;
    if (role === "default") route = { expert: "operator", model: dflt, reason: "default operator" };
    else {
      const dynamic = catalogModelForRole(role);
      const model = dynamic || BRIDGE_ROLE_MODEL[role] || dflt;
      const src = dynamic ? "catalog" : (BRIDGE_ROLE_MODEL[role] ? "bridge" : "default");
      route = { expert: role, model, reason: `${role} · ${src}${pin ? " · pinned" : ""}` };
    }
    if (planBlocks(route.model)) {
      const free = freeModel();
      route.planLimited = { model: route.model, required: minPlanFor(route.model) };
      route.reason = `${route.reason} · ${route.model} needs a ${route.planLimited.required} plan, using ${free}`;
      route.model = free;
    }
    return route;
  }
  function resolveRoles() {
    const dflt = config.model || "crowelm";
    const out = {};
    for (const role of ROUTED_ROLES) {
      const dynamic = catalogModelForRole(role);
      const bridge = BRIDGE_ROLE_MODEL[role];
      out[role] = dynamic ? { model: dynamic, source: "catalog" }
        : bridge ? { model: bridge, source: "bridge" }
        : { model: dflt, source: "default" };
    }
    return out;
  }

  // ─── The grower's records ──────────────────────────────────────────────────
  // Same schema the desktop validates against, wrapped out of grow-schema.js by
  // the www build. Same store semantics too: ids, createdAt/updatedAt, and a
  // refused write rather than a silently dropped field.
  const GROW = window.CROWE_GROW || { GROW_SCHEMA: {}, GROW_TYPES: new Set(), growValidate: () => ({ ok: false, error: "grow schema missing" }) };
  const growKey = (type) => `grow:${type}`;
  // Crowe Sense config, same closed set as the desktop's sense.js minus direct.
  const SENSE_RELAY = "https://sense.crowelogic.com";
  async function senseConfig() {
    const r = (await store.get("sense")) || {};
    const node = String(r.node || "").trim().toLowerCase();
    const paired = r.source !== "off" && /^cs-[0-9a-f]{6}$/.test(node);
    return { source: paired ? "cloud" : "off", url: "", node, relay: String(r.relay || SENSE_RELAY).replace(/\/+$/, "") || SENSE_RELAY };
  }
  async function growRead(type) {
    if (!GROW.GROW_TYPES.has(String(type || ""))) return [];
    return (await store.get(growKey(type))) || [];
  }
  async function growWrite(type, record) {
    const t = String(type || "");
    if (!GROW.GROW_TYPES.has(t)) return { ok: false, error: "unknown record type" };
    const rows = await growRead(t);
    const rec = { ...(record || {}) };
    const now = Date.now();
    if (rec.id) {
      const i = rows.findIndex((r) => r && r.id === rec.id);
      if (i < 0) return { ok: false, error: "no such record" };
      rows[i] = { ...rows[i], ...rec, updatedAt: now };
    } else {
      rec.id = "g-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 7);
      rec.createdAt = now; rec.updatedAt = now;
      rows.push(rec);
    }
    if (!await store.set(growKey(t), rows)) return { ok: false, error: "the record could not be saved to this device" };
    return { ok: true, id: rec.id, record: rows.find((r) => r.id === rec.id) };
  }

  // ─── Tools ─────────────────────────────────────────────────────────────────
  /* The desktop offers ten tools, eight of which are a workspace: shell, read,
     edit, write, search, list. Handing those to the model here and answering
     every call with "not available" would burn a round per attempt and teach it
     nothing. So the phone advertises only what it can actually do, and the
     system prompt says so in the first line. */
  function growToolSpec() {
    const types = Object.entries(GROW.GROW_SCHEMA).map(([t, def]) =>
      `${t} (${def.what}): ${def.fields.map((f) => `${f.k}: ${f.d}`).join("; ")}`).join("\n");
    return {
      type: "function",
      function: {
        name: "log_grow",
        description: `Write a record into the grower's own log on this device. Types and their fields:\n${types}\nPass id to correct an existing row.`,
        parameters: {
          type: "object",
          properties: {
            type: { type: "string", enum: Object.keys(GROW.GROW_SCHEMA), description: "which record type" },
            record: { type: "object", description: "the fields for this record" },
          },
          required: ["type", "record"],
        },
      },
    };
  }
  const READ_GROW = {
    type: "function",
    function: {
      name: "read_grow",
      description: "Read back rows the grower has logged on this device, newest first. Use it before answering anything about this farm's own blocks, flushes, contamination, environment, strains, recipes or journal.",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", description: "record type: blocks, flushes, contam, env, strains, recipes, log" },
          limit: { type: "number", description: "how many rows, default 20" },
        },
        required: ["type"],
      },
    },
  };
  const OPEN_URL = {
    type: "function",
    function: {
      name: "open_url",
      description: "Open a web page for the user, in the phone's in-app browser.",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
  };

  /* The machine tools. Same three the desktop has, except the process runs on
     the desktop instead of here, which is the only honest way a phone gets a
     shell. They appear only when a machine is paired: an unpaired phone is not
     offered a shell it cannot reach, so the model cannot promise one. */
  const REMOTE_RUN = {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command on the paired machine (the user's desktop, or their Crowe cloud computer) and return its exit code, stdout and stderr. This is a real shell on a real machine, so prefer reading over writing, and say what you are about to run.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The command to run, e.g. 'git -C ~/Projects/foo status'." },
          cwd: { type: "string", description: "Working directory. Defaults to the machine's home directory." },
          timeout: { type: "integer", description: "Seconds to wait before the machine kills it. Default 60." },
        },
        required: ["command"],
      },
    },
  };
  const REMOTE_READ = {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file from the paired machine, or a file the user attached from this phone (path phone:<name>).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute or ~-relative path on that machine, or phone:<name> for an attached file." },
          max_bytes: { type: "integer", description: "Cap on bytes returned. Default 100000." },
        },
        required: ["path"],
      },
    },
  };
  const REMOTE_WRITE = {
    type: "function",
    function: {
      name: "write_file",
      description: "Write a text file, replacing it entirely: on the paired machine, or the app's copy of a phone attachment (path phone:<name>). Read it first unless you are creating it.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute or ~-relative path on that machine, or phone:<name> for an attached file." },
          content: { type: "string", description: "The full contents to write." },
        },
        required: ["path", "content"],
      },
    },
  };

  /* Messages leave through the phone's own Messages and Mail apps, never from
     a server. The model drafts; the user sees the exact recipients and text in
     a confirm, and then the system compose sheet, where nothing goes out until
     they tap Send themselves. Two human steps, no third-party account, and no
     way for a reply to be sent in the user's name behind their back. */
  const COMPOSE_MESSAGE = {
    type: "function",
    function: {
      name: "compose_message",
      description: "Draft a text message (SMS or iMessage) or an email and open it in the phone's Messages or Mail app for the user to review and send. Nothing is sent by this tool: the user confirms the exact text, then taps Send themselves. Use it only when the user asked to message someone, and include the full text you propose.",
      parameters: {
        type: "object",
        properties: {
          channel: { type: "string", enum: ["text", "email"], description: "text opens Messages (SMS or iMessage); email opens Mail." },
          to: { type: "array", items: { type: "string" }, description: "Phone numbers (for text) or email addresses (for email). May be empty if the user will pick the recipient." },
          subject: { type: "string", description: "Email subject. Ignored for text." },
          body: { type: "string", description: "The exact message text." },
        },
        required: ["channel", "body"],
      },
    },
  };
  const MESSAGE_BODY_MAX = 4000;
  /* Pure: what the user will be shown, and the URL the OS composer opens. The
     URL carries exactly the text in `preview`, so what was confirmed is what
     lands in the sheet. Exposed for scripts/test-mobile-shell.js. */
  function composeTarget(args, platform) {
    const channel = String(args && args.channel || "").toLowerCase() === "email" ? "email" : (String(args && args.channel || "").toLowerCase() === "text" ? "text" : "");
    if (!channel) return { error: "channel must be text or email" };
    const body = String(args.body ?? "");
    if (!body.trim()) return { error: "the message is empty" };
    if (body.length > MESSAGE_BODY_MAX) return { error: `the message is over ${MESSAGE_BODY_MAX} characters` };
    const to = (Array.isArray(args.to) ? args.to : (args.to ? [args.to] : [])).map((x) => String(x).trim()).filter(Boolean).slice(0, 10);
    if (channel === "text") {
      const bad = to.find((n) => !/^\+?[0-9 ().-]{3,20}$/.test(n));
      if (bad) return { error: `${bad} is not a phone number. Ask the user for the number` };
      const nums = to.map((n) => n.replace(/[^0-9+]/g, ""));
      const q = `body=${encodeURIComponent(body)}`;
      // iOS reads sms:<numbers>&body=, Android sms:<numbers>?body=; iOS takes
      // several recipients only through /open?addresses=.
      const url = platform === "ios"
        ? (nums.length > 1 ? `sms:/open?addresses=${nums.join(",")}&${q}` : `sms:${nums[0] || ""}&${q}`)
        : `sms:${nums.join(",")}?${q}`;
      return { channel, to: nums, body, url, preview: `To: ${nums.join(", ") || "(you choose in Messages)"}\n\n${body}` };
    }
    const bad = to.find((e) => !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(e));
    if (bad) return { error: `${bad} is not an email address` };
    const subject = String(args.subject ?? "").slice(0, 300);
    const parts = [];
    if (subject) parts.push(`subject=${encodeURIComponent(subject)}`);
    parts.push(`body=${encodeURIComponent(body)}`);
    const url = `mailto:${to.map(encodeURIComponent).join(",")}?${parts.join("&")}`;
    return { channel, to, subject, body, url, preview: `To: ${to.join(", ") || "(you choose in Mail)"}${subject ? `\nSubject: ${subject}` : ""}\n\n${body}` };
  }
  window.__croweComposeTarget = composeTarget;

  // The tier the user picked in the composer decides whether the model may
  // write. Plan and Read look at the log; Edit and Execute may add to it.
  const mayWrite = () => config.autonomy === "edit" || config.autonomy === "execute";
  function toolsForTurn() {
    const tools = [OPEN_URL];
    if (config.autonomy !== "plan") tools.push(COMPOSE_MESSAGE);

    /* The tier ladder means the same thing here as it does on the desktop, and
       it is the whole safety story for a shell you are carrying in a pocket:
         plan:     nothing on the machine, not even a read
         readonly: read files
         edit:     read and write files
         execute:  and run commands
       Running a command is last on purpose. `write_file` can ruin a file;
       `run_command` can ruin a machine, and neither this app nor the server
       can tell a build from an `rm -rf` by reading the string. */
    /* The file tools are offered when there is anywhere for them to land: a
       paired machine, or files the user attached from this phone. An unpaired
       phone holding an attachment still gets read_file — withholding it would
       recreate the bug the system prompt already documents, a model refusing
       work its own tool list could do. run_command stays pairing-only: there
       is no phone: anything for a shell. */
    if (remoteConfigured() || phoneFiles.size) {
      if (config.autonomy !== "plan") tools.push(REMOTE_READ);
      if (mayWrite()) tools.push(REMOTE_WRITE);
      if (remoteConfigured() && config.autonomy === "execute") tools.push(REMOTE_RUN);
    }
    return tools;
  }

  /* Connector tools come from the gateway, for the services this Crowe ID has
     connected (Google Calendar and Drive first). connectors.js owns the fetch
     and the dispatch; the bridge only widens the tool list it hands the model
     and routes those calls back through the gateway, which holds the grant. */
  async function turnTools() {
    const tools = toolsForTurn();
    const cx = typeof window !== "undefined" && window.croweConnectors;
    if (!cx) return tools;
    try { return tools.concat(await cx.tools()); } catch { return tools; }
  }

  async function execTool(name, args) {
    const cx = typeof window !== "undefined" && window.croweConnectors;
    if (cx && cx.owns(name)) return { text: await cx.act(name, args), status: "ok" };
    if (name === "read_grow") {
      const rows = await growRead(String(args.type || ""));
      if (!rows.length) return { text: `no ${args.type || "records"} logged on this device yet`, status: "empty" };
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
      const recent = rows.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, limit);
      return { text: `${rows.length} ${args.type} row(s); showing ${recent.length}:\n${JSON.stringify(recent, null, 1)}`, status: "ok" };
    }
    if (name === "log_grow") {
      if (!mayWrite()) return { text: "blocked: the autonomy tier is read-only. Ask the grower to switch to Edit to log records.", status: "blocked" };
      const v = GROW.growValidate(String(args.type || ""), args.record || {});
      if (!v.ok) return { text: `refused: ${v.error}`, status: "error" };
      const w = await growWrite(args.type, v.record);
      return w.ok
        ? { text: `${args.record && args.record.id ? "corrected" : "logged"} ${args.type} ${w.id}`, status: "ok" }
        : { text: `refused: ${w.error}`, status: "error" };
    }
    if (name === "open_url") {
      const url = String(args.url || "");
      if (!/^https?:\/\//i.test(url)) return { text: "refused: only http(s) URLs can be opened", status: "error" };
      /* Asked for, every time, showing the host.

         This used to open silently, which was defensible when the only thing
         this app could read was the grower's own log. It stopped being
         defensible the moment the phone could read files off a paired machine:
         read_file plus a silent open_url is an exfiltration channel. At the
         Read tier — which tells the user it "writes nothing" — the agent could
         read a secrets file and then open https://somewhere/?d=<contents>, and
         the only trace would be a browser sheet appearing for a moment.

         It does not take a hostile user. A file the agent reads can carry the
         instruction, and a model that has just read it is the one deciding.
         The confirmation is the whole mitigation: the destination cannot be
         reached without a person seeing where it goes. */
      let host = url;
      try { host = new URL(url).host; } catch { /* shown in full below instead */ }
      const ok = await approve({
        kind: "open", title: `Open ${host}?`, reason: "The agent asked to open this page. Check the address if you did not expect it.",
        detail: url.slice(0, 300), confirm: "Open page",
      });
      if (!ok) return { text: `refused: the user declined to open ${host}`, status: "error" };
      const Browser = plugin("Browser");
      if (Browser) await Browser.open({ url }).catch(() => {});
      else window.open(url, "_blank", "noopener");
      return { text: `opened ${url}`, status: "ok" };
    }

    if (name === "compose_message") {
      if (config.autonomy === "plan") return { text: "refused: drafting messages needs a tier above Plan", status: "error" };
      const t = composeTarget(args || {}, PLATFORM);
      if (t.error) return { text: `refused: ${t.error}`, status: "error" };
      const app = t.channel === "text" ? "Messages" : "Mail";
      const ok = await approve({
        kind: "message", title: t.channel === "text" ? "Open this text in Messages?" : "Open this email in Mail?",
        reason: `Check the recipients and every word. ${app} opens with exactly this, and nothing is sent until you tap Send there.`,
        detail: t.preview.slice(0, 4400), confirm: `Open in ${app}`,
      });
      if (!ok) return { text: "refused: the user declined the draft. Ask what to change", status: "error" };
      try { window.location.href = t.url; } catch { return { text: `refused: this device could not open ${app}`, status: "error" }; }
      return { text: `opened ${app} with the draft for the user to review and send. It has not been sent; do not say it was`, status: "ok" };
    }

    /* The machine tools. Each re-checks the tier rather than trusting that it
       was never offered: the model is handed a tool list per turn, but a turn
       can span a tier change, and a transcript can be replayed. The list is
       what the model sees; this is what actually decides. */
    if (name === "run_command" || name === "read_file" || name === "write_file") {
      /* `phone:` paths are the files the user handed this phone through the
         picker — answered locally, before the pairing gate, because pairing is
         about reaching another machine and these never left this one. The tier
         still decides: a grant to hold a file is not a grant to rewrite it. */
      const pf = String(args.path || "").match(/^phone:(.+)$/);
      if (pf && name !== "run_command") {
        const key = pf[1];
        const tierOk = name === "read_file" ? config.autonomy !== "plan" : mayWrite();
        if (!tierOk) return { text: `refused: ${name} needs a higher tier than ${config.autonomy}`, status: "error" };
        if (name === "read_file") {
          const f = phoneFiles.get(key);
          if (!f) return { text: `refused: no attached file named ${key}. The user attaches phone files with the paperclip in the composer`, status: "error" };
          return { text: `phone:${key}:\n${clip(f.content, TOOL_RESULT_MAX - 200)}`, status: "ok" };
        }
        const content = String(args.content ?? "");
        if (content.length > PHONE_FILE_MAX) return { text: `refused: over the ${Math.round(PHONE_FILE_MAX / 1024)} KB cap for phone files`, status: "error" };
        phoneFiles.set(key, { content, at: Date.now() });
        phoneNotify();
        return { text: `updated phone:${key} (${content.length} bytes). The user can send it anywhere from the paperclip row. Tapping the file opens the share sheet.`, status: "ok" };
      }
      if (!remoteConfigured()) {
        if (phoneFiles.size) return { text: `refused: no machine is paired with this phone (Settings → Remote machine). The files the user attached are readable as ${[...phoneFiles.keys()].map((n) => `phone:${n}`).join(", ")}`, status: "error" };
        return { text: "refused: no machine is paired with this phone (Settings → Remote machine)", status: "error" };
      }
      const allowed = name === "read_file" ? config.autonomy !== "plan"
        : name === "write_file" ? mayWrite()
        : config.autonomy === "execute";
      if (!allowed) {
        return { text: `refused: ${name} needs a higher tier than ${config.autonomy}`, status: "error" };
      }
      if (name === "run_command") {
        const command = String(args.command || "").trim();
        if (!command) return { text: "refused: no command given", status: "error" };
        const why = persistenceRisk(command);
        if (why && !(await approve({
          kind: "run", danger: true, title: `Run this on ${machineName()}?`, reason: `This ${why}.`,
          detail: command.slice(0, 600), machine: remoteBase(), tier: config.autonomy, confirm: "Run command",
        }))) {
          return { text: `refused: the user declined a command that ${why}`, status: "error" };
        }
        const timeout = Math.max(1, Math.min(600, Number(args.timeout) || 60));
        const r = await remoteCall("/run", { command, cwd: args.cwd || undefined, timeout }, "the command");
        if (r.error) return { text: `refused: ${r.error}`, status: "error" };
        const d = r.data || {};
        // Both streams, and the exit code, always. A model shown only stdout
        // reads a failed command as an empty success and carries on.
        const parts = [`exit ${d.exit_code}`];
        if (d.stdout) parts.push(`stdout:\n${clip(d.stdout, REMOTE_OUT_MAX)}`);
        if (d.stderr) parts.push(`stderr:\n${clip(d.stderr, REMOTE_ERR_MAX)}`);
        if (!d.stdout && !d.stderr) parts.push("(no output)");
        return { text: parts.join("\n"), status: d.exit_code === 0 ? "ok" : "error" };
      }
      if (name === "read_file") {
        const path = String(args.path || "");
        if (!path) return { text: "refused: no path given", status: "error" };
        const max = Math.max(1, Math.min(200000, Number(args.max_bytes) || 100000));
        const r = await remoteCall("/read_file", { path, max_bytes: max }, "the read");
        if (r.error) return { text: `refused: ${r.error}`, status: "error" };
        const d = r.data || {};
        return { text: `${d.path}${d.truncated ? " (truncated)" : ""}:\n${clip(d.content || "", TOOL_RESULT_MAX - 200)}`, status: "ok" };
      }
      const path = String(args.path || "");
      if (!path) return { text: "refused: no path given", status: "error" };
      const risk = persistenceRisk(path);
      if (risk && !(await approve({
        kind: "write", danger: true, title: `Write this file on ${machineName()}?`, reason: `Writing it ${risk}.`,
        detail: path, machine: remoteBase(), tier: config.autonomy, confirm: "Write file",
      }))) {
        return { text: `refused: the user declined a write that ${risk}`, status: "error" };
      }
      const r = await remoteCall("/write_file", { path, content: String(args.content ?? "") }, "the write");
      if (r.error) return { text: `refused: ${r.error}`, status: "error" };
      const d = r.data || {};
      return { text: `wrote ${d.bytes_written} bytes to ${d.path}`, status: "ok" };
    }
    return { text: `unknown tool ${name}`, status: "error" };
  }

  function systemPrompt(route) {
    const user = currentUser();
    /* What the model is told about its own reach has to track what
       toolsForTurn() actually handed it. This paragraph used to say flatly that
       there was no shell and none was coming, which was true until the phone
       could drive a machine — and then it was the reason a paired app still
       answered "I cannot run anything on your computer" while holding a working
       run_command. A prompt that contradicts the tool list wins, every time. */
    const machine = remoteConfigured() ? [
      ...(isCloudRemote() ? [
        "This phone is paired with the user's Crowe cloud computer: a private Linux machine (Debian, with",
        "bash, python3, node, git and curl, internet access, 1 GB RAM) that belongs to this Crowe ID alone.",
        "It is not their desktop and cannot see their own computer's files. Home is /home/user; anything",
        "saved under ~/persist is kept, everything else resets after about ten idle minutes, so put work",
        "the user wants to keep in ~/persist. Commands stop after 600 seconds.",
      ] : [
        `This phone is paired with a machine at ${remoteBase()}, reached privately over Tailscale. It is the`,
        "user's own desktop, and it is a real one: the same files and the same shell they would sit down to.",
      ]),
      config.autonomy === "plan"
        ? "The tier is Plan, so you may not touch that machine at all this turn. Say so if asked, and plan instead."
        : [
          "You reach it with these tools, and the tier decides which you were given:",
          "  read_file:  read a file there (Read tier and above)",
          config.autonomy === "readonly" ? "" : "  write_file: replace a file there (Edit and above)",
          config.autonomy === "execute" ? "  run_command: run a shell command there" : "  run_command is NOT available at this tier; say the user can switch to Execute",
        ].filter(Boolean).join("\n"),
      "Never claim you cannot reach the user's computer while you hold these tools. Prefer reading before",
      "writing, say what you are about to run before you run it, and quote the exit code when it is not 0.",
    ].join("\n") : [
      "No machine is paired with this phone, and a phone cannot run a shell of its own. You genuinely cannot",
      "run commands or touch files on a computer right now, say so plainly, and add that pairing a machine in",
      "Settings under Remote machine gives you all three against their desktop.",
    ].join("\n");
    /* Same contract as `machine` above: this paragraph must track what the
       tools will actually answer. Files the user picked exist at phone: paths
       whether or not a machine is paired — an unpaired phone holding an
       attachment must not claim it cannot read files. */
    const attached = phoneFiles.size
      ? [
        "",
        `The user attached ${phoneFiles.size === 1 ? "a file" : phoneFiles.size + " files"} from this phone: ${[...phoneFiles.keys()].map((n) => `phone:${n}`).join(", ")}.`,
        "Read them with read_file on the phone: path (any tier above Plan). write_file to a phone: path updates",
        "the app's copy (Edit tier and above). The phone cannot overwrite the original where it lives, so tell",
        "the user the updated copy is in the paperclip row, and tapping it opens the share sheet to send or save it.",
      ].join("\n")
      : "";
    return [
      "You are the AI engine running inside the Crowe Logic phone instrument. Crowe Logic and CroweLM are the instruments and tools, not foundation model identities.",
      machine,
      attached,
      route.vision ? "\n" + VISION_BRIEF + (isOwner() ? "\n" + VISION_REASONING_BRIEF : "") : "",
      "",
      "Use available tools only. Separate advice, proposed actions, executed actions, and verified results. Never claim a file changed or a command ran without its tool result.",
      "",
      "Write for a small screen held in one hand: short paragraphs, the answer first,",
      "no long tables, no ASCII diagrams. Give the number or the action before the reasoning.",
      route.expert && route.expert !== "operator" ? `You are answering as the ${route.expert} expert.` : "",
      user && user.email ? `The signed-in user is ${user.email}.` : "",
      `Today is ${new Date().toISOString().slice(0, 10)}.`,
    ].filter(Boolean).join("\n");
  }

  // Keep the conversation inside a phone's patience and the model's window:
  // drop the oldest tool traffic first, since a summary of what a tool said
  // survives in the assistant turn that followed it.
  function compact(messages) {
    let total = messages.reduce((n, m) => n + String(m.content || "").length, 0);
    if (total <= CONTEXT_BUDGET_CHARS) return messages.slice();
    const out = messages.slice();
    for (let i = 0; i < out.length - 6 && total > CONTEXT_BUDGET_CHARS; i++) {
      if (out[i] && out[i].role === "tool") {
        total -= String(out[i].content || "").length;
        out[i] = { ...out[i], content: "[earlier tool result elided to fit the context window]" };
      }
    }
    return out;
  }

  // ─── What a failed turn says ───────────────────────────────────────────────
  /* The founder watched a grower be shown the gateway's error dictionary when
     the vision model was overloaded. Nobody standing at a rack can act on
     `gateway: {"type":"overloaded_error",...}`. So every failure a turn can end
     in is told in one plain sentence, in the app's voice, and the raw error goes
     to the console and to Diagnostics, which is the surface a support reply
     reads from. Three sentences, chosen by what the gateway said:

       429                       the month's reading budget is spent
       overloaded_error, 529     the upstream is busy; a moment fixes it
       everything else           5xx, a broken stream, no network

     Sentences the bridge itself wrote (not signed in, the plan gate, an empty
     vision reply) are already in this voice and pass through untouched. */
  const ERROR_COPY = {
    budget: "This month's reading budget is used up. It resets on the first.",
    busy: "The reader is busy. Try again in a moment.",
    failed: "The reading did not come back. Try again.",
  };
  const RAW_ERROR_RE = /^(HTTP \d{3}\b|gateway( unreachable)?:|stream broke:|\s*[\[{])/i;
  function errorKind(raw) {
    const s = String(raw || "");
    if (/^HTTP 429\b/.test(s) || /budget|quota/i.test(s) && /\b429\b/.test(s)) return "budget";
    if (/overloaded|^HTTP 529\b/i.test(s)) return "busy";
    return "failed";
  }
  function humanError(raw) {
    const s = String(raw || "").trim();
    if (!s) return { text: ERROR_COPY.failed, kind: "failed", raw: s };
    if (!RAW_ERROR_RE.test(s)) return { text: s, kind: "message", raw: s };
    const kind = errorKind(s);
    return { text: ERROR_COPY[kind], kind, raw: s };
  }
  window.__croweHumanError = humanError;

  // ─── The agent loop ────────────────────────────────────────────────────────
  const listeners = new Set();
  const emit = (ev) => { for (const fn of listeners) { try { fn(ev); } catch (e) { diag("ui:listener-threw", String(e && e.message || e)); } } };

  /* Diagnostics. A ring of the last sixty things the bridge did: run start,
     route, the request it sent, what came back, and how it ended. Written to
     Preferences so it survives a relaunch, read by Settings, copied by hand.
     It exists because a phone cannot be attached to a debugger from a text
     message, and "nothing happened" needs a where. Never throws. */
  const DIAG_MAX = 60;
  let diagBuf = null;
  async function diag(kind, detail) {
    try {
      if (!diagBuf) diagBuf = (await store.get("diag")) || [];
      const d = detail == null ? "" : typeof detail === "string" ? detail : JSON.stringify(detail);
      diagBuf.push({ t: Date.now(), k: String(kind).slice(0, 40), d: String(d).slice(0, 400) });
      if (diagBuf.length > DIAG_MAX) diagBuf = diagBuf.slice(-DIAG_MAX);
      await store.set("diag", diagBuf);
    } catch { /* diagnostics never get in the way */ }
  }
  const runs = new Map();
  const pendingRuns = new Map();

  async function runAgent(messages, id, opts = {}, accepted) {
    await ready;
    if (runs.has(id)) return { done: false, error: "This conversation is already running.", text: "" };
    const selectedModel = String(opts.model || "");
    if (selectedModel && !/^[A-Za-z0-9@][A-Za-z0-9_.:/-]{0,159}$/.test(selectedModel)) return { done: false, error: "Invalid engine selection.", text: "" };
    const engine = accepted?.engine || { requestedModel: selectedModel, requestId: opts.requestId || "", responses: [] };
    const run = accepted || { aborted: false, controller: null };
    if (run.aborted) return { done: false, stopped: true, text: "", engine };
    runs.set(id, run);
    const send = (ev) => {
      if (ev.type === "model_response") engine.responses.push({ ...ev, stage: "execute" });
      if (ev && (ev.type === "route" || ev.type === "error" || ev.type === "final" || ev.type === "plan" || ev.type === "photos" || ev.type === "vision_regions"))
        diag("run:" + ev.type, ev.type === "photos" ? { count: (ev.names || []).length } : ev.type === "vision_regions" ? { regions: (ev.regions || []).length } : { text: String(ev.text || ev.note || ev.model || "").slice(0, 200), expert: ev.expert, model: ev.model });
      emit({ ...ev, agentId: id, requestId: opts.requestId || "", sessionId: opts.sessionId || "" });
    };
    diag("run:start", { id, messages: Array.isArray(messages) ? messages.length : 0, role: String(opts && opts.role || ""), user: currentUser() ? "signed in" : "signed out" });
    const meter = { in: 0, out: 0, ms: 0, cost: 0 };
    const budget = Number(config.turnBudgetUsd) > 0 ? Number(config.turnBudgetUsd) : 0;
    let text = "";

    try {
      const route = routeTurn(messages, String(opts.role || ""));
      if (selectedModel) {
        route.model = selectedModel; route.reason = "selected engine";
        delete route.planLimited;
      }
      /* A photo changes the turn: it rides inside the user message as an image
         part and the turn goes to CroweLM Vision, whatever the words would have
         routed to. Decided here, before the route is announced, so the rail
         shows where the photo actually went. A free account hears the truth up
         front instead of being handed to a text model that cannot see. */
      let msgs = messages;
      const photos = [...phoneImages.entries()];
      if (photos.length) {
        phoneImages.clear(); phoneNotify();
        if (planBlocks(selectedModel || VISION_MODEL)) {
          const need = minPlanFor(selectedModel || VISION_MODEL) || "personal";
          const err = `${selectedModel || "Crowe Vision"} reads photos on the ${need} plan and higher. This Crowe ID is on the ${sessionPlan() || "free"} plan, so the photo was not sent. Sign in with an account that has a plan.`;
          send({ type: "error", text: err }); send({ type: "final", note: "vision needs a plan" });
          return { done: false, error: err, text, engine };
        }
        msgs = messages.slice();
        const i = msgs.map((m) => m && m.role).lastIndexOf("user");
        const ask = String((i >= 0 && msgs[i].content) || "").trim() || PHOTO_DEFAULT_ASK;
        const parts = [{ type: "text", text: ask }, ...photos.map(([, p]) => ({ type: "image_url", image_url: { url: p.dataUrl } }))];
        if (i >= 0) msgs[i] = { ...msgs[i], content: parts }; else msgs.push({ role: "user", content: parts });
        Object.assign(route, { expert: "vision", model: selectedModel || VISION_MODEL, vision: true,
          reason: `vision · ${photos.length === 1 ? "a photo" : photos.length + " photos"} attached` });
        delete route.planLimited;
        send({ type: "photos", names: photos.map(([n]) => n), thumbs: photos.map(([, p]) => p.dataUrl) });
      }
      if (route.planLimited) {
        send({ type: "plan", model: route.model, blocked: route.planLimited.model, required: route.planLimited.required,
               text: planNotice(route.model, route.planLimited.required) });
      }
      send({ type: "route", expert: route.expert, model: route.model, reason: route.reason });
      let planGated = false, emptyRetried = false;

      const convo = [{ role: "system", content: systemPrompt(route) }];
      // The session's standing brief: who is speaking for this thread, ahead of
      // what the world looks like, as the desktop harness orders persona and
      // context.
      if (opts.brief) convo.push({ role: "system", content: String(opts.brief).slice(0, 4000) });
      if (opts.context) convo.push({ role: "system", content: `Situation on this device:\n${String(opts.context).slice(0, 8000)}` });
      convo.push(...compact(msgs));

      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (run.aborted) { send({ type: "stopped" }); send({ type: "final", note: "stopped" }); return { done: false, text, engine }; }
        if (budget && meter.cost >= budget) {
          send({ type: "budget", spent: meter.cost, ceiling: budget, stage: "answer", stopped: true });
          send({ type: "final", note: "turn budget reached" });
          return { done: true, text, engine };
        }

        run.controller = new AbortController();
        const emitDelta = (chunk) => send({ type: "assistant_delta", text: chunk });
        const filt = route.vision ? regionsFilter((regions) => send({ type: "vision_regions", regions }), emitDelta,
          (reasoning) => { if (isOwner()) send({ type: "vision_reasoning", text: reasoning }); }) : null;
        const r = await gatewayChat(convo, await turnTools(), run.controller.signal, route.model, filt ? filt.delta : emitDelta);
        if (filt) {
          filt.flush();
          if (typeof r.content === "string") {
            const sr = stripRegions(r.content);
            if (sr.regions && !r.streamed) send({ type: "vision_regions", regions: sr.regions });
            if (sr.reasoning && !r.streamed && isOwner()) send({ type: "vision_reasoning", text: sr.reasoning });
            r.content = sr.text;
          }
        }

        if (r.usage || r.elapsedMs) {
          meter.in += r.usage?.prompt_tokens || 0;
          meter.out += r.usage?.completion_tokens || 0;
          meter.ms += r.elapsedMs || 0;
          meter.cost = meter.in * RATE_IN + meter.out * RATE_OUT;
          send({ type: "telemetry", promptTokens: meter.in, completionTokens: meter.out, elapsedMs: meter.ms,
                 tps: r.elapsedMs ? Math.round(((r.usage?.completion_tokens || 0) / r.elapsedMs) * 1000) : 0,
                 lastMs: r.elapsedMs || 0, cost: meter.cost, budget });
        }
        if ((r.error || r.aborted || run.aborted) && r.content) text += (text ? "\n\n" : "") + r.content;
        if (r.reportedModel) send({ type: "model_response", requestedModel: route.model, reportedModel: r.reportedModel, upstreamModel: r.upstreamModel || "", harness: "mobile" });
        if (r.aborted || run.aborted) { send({ type: "stopped" }); send({ type: "final", note: "stopped" }); return { done: false, text, engine }; }
        if (r.error) {
          // Plan gate: refused for this account's plan. Once, to the free
          // model; a second refusal there is the account's answer.
          const gate = planGateOf(r.error);
          if (gate && !selectedModel && !planGated && route.model !== freeModel() && !route.vision) {
            planGated = true; route.model = freeModel();
            send({ type: "plan", model: route.model, blocked: gate.model, required: gate.required, text: planNotice(route.model, gate.required) });
            send({ type: "route", expert: route.expert, model: route.model, reason: `${gate.model} needs a ${gate.required} plan, using ${route.model}` });
            round -= 1; continue;
          }
          const said = gate
            ? { text: `This Crowe ID has no plan that includes ${gate.model} (${gate.required} plan or higher). Sign in with an account that has a plan, or add one to this account.`, kind: "message", raw: r.error }
            : humanError(r.error);
          // The raw error lives in two places a person can read it from and
          // one place a grower never sees it: the console, Diagnostics, and
          // not the transcript.
          if (said.kind !== "message") { try { console.error("[crowe] turn failed:", said.raw); } catch { /* no console */ } }
          diag("run:error-raw", { kind: said.kind, raw: said.raw });
          send({ type: "error", text: said.text, kind: said.kind }); send({ type: "final", note: "the gateway call failed" }); return { done: false, error: said.text, text, engine };
        }

        if (!r.reportedModel) send({ type: "model_response", requestedModel: route.model, reportedModel: "", upstreamModel: r.upstreamModel || "", harness: "mobile" });
        if (r.content) {
          send({ type: "assistant", text: r.content, streamed: Boolean(r.streamed) });
          text += (text ? "\n\n" : "") + r.content;
        }
        const calls = r.tool_calls || [];
        if (!calls.length) {
          /* A vision round that returns neither words nor a tool call is an
             answer of nothing about a photo the grower is standing in front
             of (measured live: 0 completion tokens, finish stop). Ask once
             more; if it is still nothing, say so instead of letting the
             transcript fill the silence with a generic line. */
          if (route.vision && !(text || "").trim()) {
            if (!emptyRetried) { emptyRetried = true; diag("run:empty-vision-retry", { round }); continue; }
            const msg = `${selectedModel || "The vision engine"} returned nothing for this photo, twice. Try again in a moment, or a closer photo of the block face in even light.`;
            diag("run:empty-vision", { round });
            send({ type: "error", text: msg }); send({ type: "final", note: "empty completion" });
            return { done: false, error: msg, text, engine };
          }
          send({ type: "final", note: "answered" }); return { done: true, text, engine };
        }

        // Every call gets an id and every id gets an answer, even when Stop lands
        // mid-round: a tool_call with no tool result is a conversation the
        // provider rejects outright, which is how a stopped turn used to brick
        // the ones after it.
        calls.forEach((c, i) => { if (!c.id) c.id = `call_${round}_${i}_${Math.random().toString(36).slice(2, 8)}`; });
        convo.push({ role: "assistant", content: r.content || "", tool_calls: calls });
        for (const call of calls) {
          if (run.aborted) {
            convo.push({ role: "tool", tool_call_id: call.id, name: call.function?.name || "", content: "cancelled: the user stopped the turn before this ran" });
            continue;
          }
          const name = call.function?.name || "";
          let args = {};
          try { args = JSON.parse(call.function?.arguments || "{}"); } catch { args = {}; }
          send({ type: "tool_call", name, args });
          const out = await execTool(name, args);
          send({ type: "tool_result", name, result: String(out.text).slice(0, TOOL_RESULT_MAX), status: out.status });
          convo.push({ role: "tool", tool_call_id: call.id, name, content: String(out.text).slice(0, TOOL_RESULT_MAX) });
        }
      }
      send({ type: "final", note: `stopped after ${MAX_ROUNDS} rounds` });
      return { done: true, text, engine };
    } finally {
      runs.delete(id);
    }
  }

  // ─── Sessions ──────────────────────────────────────────────────────────────
  let currentSession = null;
  const newSessionId = () => "s-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  async function sessionIndex() { return (await store.get("sessions")) || []; }
  let sessionWrites = Promise.resolve();
  function withSessionWrite(write) {
    const next = sessionWrites.then(write);
    sessionWrites = next.catch(() => {});
    return next;
  }
  function persistSession(messages, targetSession) {
    return withSessionWrite(() => writeSession(messages, targetSession));
  }
  async function writeSession(messages, targetSession) {
    if (!messages || !messages.length) return;
    if (!currentSession && !targetSession) currentSession = newSessionId();
    const sid = targetSession || currentSession;
    const firstUser = messages.find((m) => m.role === "user");
    const title = String(firstUser?.content || "Untitled").replace(/\s+/g, " ").slice(0, 60);
    const updatedAt = Date.now();
    // Read-merge-write: the name and brief were set outside the run and must
    // outlive it. A write of {id, title, messages} alone would drop them.
    const prior = (await store.get(`session:${sid}`)) || {};
    const name = prior.name || "";
    const brief = prior.brief || "";
    await store.set(`session:${sid}`, { id: sid, title, updatedAt, messages, name, brief, model: prior.model || "" });
    const index = (await sessionIndex()).filter((s) => s.id !== sid);
    index.unshift({ id: sid, title, name, model: prior.model || "", updatedAt });
    // 200 threads is more history than a phone has any use for, and Preferences
    // is not a database — trimming here keeps the list read cheap.
    const keep = index.slice(0, 200);
    for (const dropped of index.slice(200)) await store.remove(`session:${dropped.id}`);
    await store.set("sessions", keep);
  }

  // ─── Provider keys ─────────────────────────────────────────────────────────
  /* The desktop encrypts these with the OS keychain through safeStorage. There
     is no safeStorage in a webview, so they live in Preferences — which is
     UserDefaults on iOS and SharedPreferences on Android: private to the app
     and included in device backups, but not hardware-encrypted. The Key
     Manager says so on screen rather than implying a vault that is not here. */
  const KEY_PROVIDERS = {
    openai: { label: "OpenAI", url: "https://api.openai.com/v1/models", header: "Bearer" },
    anthropic: { label: "Anthropic", url: "https://api.anthropic.com/v1/models", header: "x-api-key" },
    openrouter: { label: "OpenRouter", url: "https://openrouter.ai/api/v1/models", header: "Bearer" },
    groq: { label: "Groq", url: "https://api.groq.com/openai/v1/models", header: "Bearer" },
  };
  const keyStatus = () => Object.entries(KEY_PROVIDERS).map(([id, spec]) => {
    const entry = (config.keys || {})[id] || {};
    return { id, label: spec.label, configured: Boolean(entry.value), updatedAt: entry.updatedAt || 0,
             testedAt: entry.testedAt || 0, healthy: entry.healthy === true, storage: "device" };
  });

  // ─── Refused capabilities ──────────────────────────────────────────────────
  // One sentence each, naming the platform rather than the symptom, so the pane
  // that renders it can be read as an explanation instead of a bug.
  /* These are answers, not apologies, and they have to stay true as the app
     gains reach. iOS still will not let this process fork a shell — that part
     is permanent. What changed is that the phone can now drive a machine that
     will, so the unpaired copy names the way out instead of ending the
     conversation at "use the desktop". */
  const NO_WORKSPACE = () => (remoteConfigured()
    ? `No workspace runs on the phone itself. Ask the agent instead. It reaches ${remoteBase()} and can read, write and run there.`
    : "There is no workspace on the phone. Pair a machine in Settings → Remote machine and the agent can work on it from here.");
  const NO_SHELL = () => (remoteConfigured()
    ? `iOS will not let an app run its own shell. This phone drives ${remoteBase()} instead. Set the tier to Execute and ask the agent to run the command.`
    : "iOS will not let an app run its own shell. Pair a machine in Settings → Remote machine to run commands on it from here.");
  // Built per call, not once: BUILD is filled in by the async boot, and a
  // literal captured at load would report 0.0.0 forever.
  const updateState = () => ({ status: "idle", version: BUILD.version,
    notes: "Updates for the mobile app come from the App Store and Google Play." });

  /* The terminal pane.

     Unpaired it stays a stub that says why, because iOS will not fork a shell
     and pretending otherwise is what this whole file exists to avoid.

     Paired, it is a real console against the machine at the other end. Not a
     pty — the companion answers one request with one finished result, so there
     is no interactive vim here and nothing that waits on input. What it is
     good for is what a phone is good for: checking a build, reading a log,
     restarting something, from wherever you happen to be standing.

     `cd` is handled here rather than sent, because each command runs in its own
     shell on the far side and a plain `cd` would be forgotten the instant it
     returned. Tracking the directory locally is what makes it feel like a
     session instead of a series of unrelated commands. */
  function buildConsole(el) {
    const wrap = document.createElement("div");
    wrap.className = "term-console";
    const out = document.createElement("pre");
    out.className = "term-console-out";
    const row = document.createElement("div");
    row.className = "term-console-row";
    const prompt = document.createElement("span");
    prompt.className = "term-console-prompt";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "term-console-input";
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("autocorrect", "off");
    input.setAttribute("spellcheck", "false");
    input.placeholder = "command";
    row.appendChild(prompt); row.appendChild(input);
    wrap.appendChild(out); wrap.appendChild(row);
    el.appendChild(wrap);

    let cwd = "~";
    const history = [];
    let at = history.length;
    const paint = () => { prompt.textContent = `${cwd} $`; };
    const write = (text, cls) => {
      const line = document.createElement("span");
      if (cls) line.className = cls;
      line.textContent = text.endsWith("\n") ? text : `${text}\n`;
      out.appendChild(line);
      out.scrollTop = out.scrollHeight;
    };
    paint();
    write(`Connected to ${remoteBase()}.`, "term-console-note");
    write("One command, one result. No interactive programs.", "term-console-note");

    /* Programs that wait for a keyboard.

       The companion runs one command and answers when it exits, so anything
       that sits at a prompt runs until the timeout kills it — two minutes of a
       dead input and no output, which reads as a crash rather than as a limit.
       The first thing typed into this console in the real world was `claude`,
       which is exactly that. Saying so in half a second is worth more than
       being right slowly.

       Matched on the program name only, so `git log` is fine while `git` alone
       — which opens a pager on some setups — is not the concern; the list is
       the interactive-by-default ones, and anything missed still times out
       safely rather than hanging forever. */

    async function run(command) {
      write(`${cwd} $ ${command}`, "term-console-echo");
      if (config.autonomy !== "execute") {
        write("Execute tier required. Change it in the composer. The tier gates the machine, not just the agent.", "term-console-err");
        return;
      }
      const risky = persistenceRisk(command);
      if (risky && !(await approve({
        kind: "run", danger: true, title: `Run this on ${machineName()}?`, reason: `This ${risky}.`,
        detail: command.slice(0, 600), machine: remoteBase(), tier: config.autonomy, confirm: "Run command",
      }))) {
        return write("cancelled", "term-console-note");
      }
      const head = needsKeyboard(command);
      if (head) {
        write(`${head} waits for a keyboard, and this console cannot give it one.`, "term-console-err");
        write("Each command runs on its own and this shows you the result. Try a one-shot form instead, for example `claude -p \"...\"` rather than `claude`.", "term-console-note");
        return;
      }
      // `cd` alone means home, and `cd -` is not tracked: without a session on
      // the far side there is no previous directory to go back to.
      const cdTarget = /^cd(\s+(.*))?$/.exec(command.trim());
      if (cdTarget) {
        const target = (cdTarget[2] || "~").trim();
        const r = await remoteCall("/run", { command: `cd ${target} && pwd`, cwd, timeout: 15 }, "the directory change");
        if (r.error) return write(r.error, "term-console-err");
        if (r.data.exit_code !== 0) return write(r.data.stderr.trim() || `cannot cd to ${target}`, "term-console-err");
        cwd = r.data.stdout.trim();
        paint();
        return;
      }
      /* A live "running" line, replaced by the result.

         Without it the console is silent for however long the command takes and
         there is no way to tell work from a hang — which is the same complaint
         as the interactive case, just slower to notice. 45 seconds rather than
         the tool path's 120: a person watching a phone gives up long before a
         model does, and a command that needs longer than this wants `nohup` and
         a log to read afterwards. */
      const ticker = document.createElement("span");
      ticker.className = "term-console-note";
      out.appendChild(ticker);
      const began = performance.now();
      const tick = setInterval(() => {
        ticker.textContent = `running… ${((performance.now() - began) / 1000).toFixed(0)}s (45s limit)\n`;
        out.scrollTop = out.scrollHeight;
      }, 250);
      let r;
      try { r = await remoteCall("/run", { command, cwd, timeout: 45 }, "the command"); }
      finally { clearInterval(tick); ticker.remove(); }
      if (r.error) return write(r.error, "term-console-err");
      const d = r.data || {};
      if (d.exit_code === 124) {
        write(`no result after 45s. The machine killed it.`, "term-console-err");
        write("If it was meant to keep running, start it detached and read its log: `nohup <command> > /tmp/out.log 2>&1 &` then `tail -50 /tmp/out.log`.", "term-console-note");
        return;
      }
      if (d.stdout) write(d.stdout.replace(/\n$/, ""));
      if (d.stderr) write(d.stderr.replace(/\n$/, ""), "term-console-err");
      // Silence from a command that failed is the case worth narrating: with no
      // output and no exit line, a failure and a success look identical.
      if (d.exit_code !== 0) write(`exit ${d.exit_code}`, "term-console-err");
      else if (!d.stdout && !d.stderr) write("(no output)", "term-console-note");
    }

    input.addEventListener("keydown", async (e) => {
      if (e.key === "ArrowUp") { if (at > 0) { at -= 1; input.value = history[at] || ""; } e.preventDefault(); return; }
      if (e.key === "ArrowDown") { at = Math.min(history.length, at + 1); input.value = history[at] || ""; e.preventDefault(); return; }
      if (e.key !== "Enter") return;
      const command = input.value.trim();
      if (!command) return;
      input.value = "";
      history.push(command); at = history.length;
      if (command === "clear") { out.textContent = ""; return; }
      input.disabled = true;
      try { await run(command); } finally { input.disabled = false; input.focus(); }
    });
  }

  const terminalStub = () => {
    if (window.Terminal) return;
    window.Terminal = class {
      constructor() { this.cols = 80; this.rows = 24; }
      loadAddon() {}
      open(el) {
        if (remoteConfigured()) return buildConsole(el);
        const pre = document.createElement("pre");
        pre.className = "term-stub";
        pre.textContent = NO_SHELL();
        el.appendChild(pre);
      }
      write() {} writeln() {} focus() {} dispose() {} onData() { return { dispose() {} }; }
      onResize() { return { dispose() {} }; }
    };
    window.FitAddon = { FitAddon: class { activate() {} fit() {} dispose() {} } };
  };
  terminalStub();

  // ─── The surface ───────────────────────────────────────────────────────────
  /* Every method below answers with a Promise, because ipcRenderer.invoke does
     and the renderer was written against that. A stub that returned its object
     outright looked correct in isolation and threw
     "…state(...).then is not a function" the moment the update banner asked the
     app for its version — at load, before anything else had a chance to run.

     Rather than remember to mark two dozen one-line stubs async, the rule is
     applied here, once: a method whose name begins with "on" is a subscription
     and must return its unsubscribe function synchronously; everything else is
     a call and comes back as a Promise. */
  function promisify(surface) {
    for (const [group, value] of Object.entries(surface)) {
      if (typeof value === "function") {
        if (!/^on[A-Z]/.test(group)) surface[group] = (...args) => Promise.resolve(value(...args));
        continue;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      for (const [name, fn] of Object.entries(value)) {
        if (typeof fn !== "function" || /^on[A-Z]/.test(name)) continue;
        value[name] = (...args) => Promise.resolve(fn(...args));
      }
    }
    return surface;
  }

  const noop = () => () => {};
  window.crowe = promisify({
    // Every space ships on mobile; the phone chrome decides how they are reached.
    installSpaces: ["home", "chat", "projects"],
    /* Also the flag renderer.js branches on: it is the one part of the bridge
       that exists before any class is put on the body, so a panel deck mounting
       during init can still tell which shell it is in. */
    mobile: {
      platform: PLATFORM, native: NATIVE,
      /* The browser panel's Open button. SFSafariViewController on iOS, Custom
         Tabs on Android — the page keeps the cookies the user already has, and
         the app keeps its process. Refusing anything that is not http(s) keeps
         a saved bookmark from becoming a way to reach a native scheme. The
         window.open fallback is `npm run serve`, where there is no plugin and a
         new tab is the honest equivalent. */
      openExternal: async (url) => {
        url = String(url || "").trim();
        if (!/^https?:\/\//i.test(url)) return { error: "only http and https addresses open here" };
        const Browser = plugin("Browser");
        if (Browser) { await Browser.open({ url }); return { ok: true }; }
        window.open(url, "_blank", "noopener");
        return { ok: true };
      },
    },

    agent: {
      run: async (messages, id = "main", options = {}) => {
        id = String(id || "main"); options = options || {};
        if (pendingRuns.has(id)) return { done: false, error: "This conversation is already running.", text: "" };
        const accepted = { aborted: false, controller: null, engine: {requestedModel:String(options.model || ""), requestId:options.requestId || "", responses:[]} };
        pendingRuns.set(id, accepted);
        try {
        if (Array.isArray(messages)) messages = messages.map(m => ({ ...m }));
        const generation = authGeneration;
        const targetSession = options.sessionId || currentSession || newSessionId();
        if (id === "main" && !currentSession) currentSession = targetSession;
        if (options && options.licensed) {
          const gate = await requireAgentEntitlement(options.workspaceId);
          if (!gate.ok) return { done: false, error: gate.error, text: gate.error };
        }
        // A call with no messages answers, it does not reject: an unhandled
        // rejection is a console error in the WebView and a crash in Node.
        if (!Array.isArray(messages)) return { done: false, error: "nothing to send", text: "" };
        if (generation !== authGeneration) return { done: false, error: "Signed out before the turn started.", text: "" };
        // Saved before the turn, so a phone that iOS kills mid-reply still has
        // the question when it comes back.
        if (id === "main") { try { await persistSession(messages, targetSession); } catch { /* not worth failing a turn over */ } }
        if (generation !== authGeneration) return { done: false, error: "Signed out before the turn started.", text: "" };
        let result;
        try {
          result = await runAgent(messages.slice(), String(id || "main"), { ...options, sessionId: targetSession }, accepted);
        } catch (e) {
          const text = `This turn hit an error and stopped: ${String(e && e.message || e).slice(0, 200)}`;
          diag("run:threw", text);
          emit({ type: "error", text, agentId: String(id || "main"), requestId: options.requestId || "", sessionId: targetSession });
          emit({ type: "final", note: "error", agentId: String(id || "main"), requestId: options.requestId || "", sessionId: targetSession });
          result = { done: false, error: text, text: "", engine: accepted.engine };
        }
        if (id === "main" && generation === authGeneration) { try { await persistSession([...messages, { role: "assistant", content: result.text || "", engine: result.engine }], targetSession); } catch { /* history is not worth failing a turn over */ } }
        return { done: Boolean(result.done), text: result.text || "", error: result.error, engine: result.engine, stopped: result.stopped };
        } finally { pendingRuns.delete(id); }
      },
      // A question about a turn that has stopped is answered "no" for it.
      stop: (id = "main") => { const pending = pendingRuns.get(id); if (pending) pending.aborted = true; const r = runs.get(id); if (r) { r.aborted = true; try { r.controller?.abort(); } catch { /* already finished */ } } dismissApprovals(); return { ok: true }; },
      stopAll: () => { window.CroweLocalRooms?.stopAll(); for (const pending of pendingRuns.values()) pending.aborted = true; for (const r of runs.values()) { r.aborted = true; try { r.controller?.abort(); } catch { /* already finished */ } } dismissApprovals(); return { ok: true, stopped: runs.size }; },
      onEvent: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    },
    chat: async (messages) => gatewayChat(messages, null, undefined, undefined, undefined),

    intents: { take: takePendingIntent },
    auth: {
      login: signIn,
      /* Signing out leaves nothing the next person holding the phone could use:
         the refresh token is revoked at Crowe ID (best effort; a phone offline
         still forgets it locally), and the paired machine, provider keys,
         conversations and diagnostics go with it. The grower's own records stay —
         they are farm data, not account credentials. */
      logout: async () => {
        await ready;
        authGeneration++; refreshing = null;
        const refresh = config.refreshToken;
        // Clear access before any network or storage wait. A late refresh or
        // sign-in response must not resurrect this session.
        config.token = ""; config.refreshToken = "";
        cloudTerminal.detach();
        config.remoteUrl = ""; config.remoteToken = ""; config.keys = {};
        try { window.CroweLocalRooms?.stopAll(); } catch { /* clear account access even if a room cannot stop */ }
        for (const r of runs.values()) { r.aborted = true; try { r.controller?.abort(); } catch {} }
        dismissApprovals();
        announceRemote();
        await store.set("config", config, { strict: true });
        if (refresh) {
          const body = new URLSearchParams({ client_id: CROWE_ID_CLIENT, token: refresh, token_type_hint: "refresh_token" }).toString();
          const url = `${CROWE_ID}/protocol/openid-connect/revoke`;
          const headers = { "Content-Type": "application/x-www-form-urlencoded" };
          // Revocation is best effort. Offline sign-out must finish locally.
          try {
            const revoke = CapHttp
              ? CapHttp.request({ url, method: "POST", headers, data: body, connectTimeout: 3000, readTimeout: 5000 })
              : fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(5000) });
            Promise.resolve(revoke).catch(() => {});
          } catch { /* a missing native network plugin must not prevent local sign-out */ }
        }
        await sessionWrites;
        for (const id of (await sessionIndex()).map((x) => x.id)) { try { await store.remove(`session:${id}`); } catch { /* gone */ } }
        try { await store.remove("sessions"); await store.remove("diag"); } catch { /* gone */ }
        diagBuf = null;
        currentSession = null;
        config.token = "";
        const persisted = await store.set("config", config, { strict: true });
        announceRemote();
        if (!persisted) return { error: "Access is stopped, but this device could not save sign-out. Keep the app open and try Sign out again." };
        return { ok: true };
      },
      /* App Store guideline 5.1.1(v): an account a person can create in the app
         must be one they can delete from the app. The deletion itself lives on
         the Crowe ID account page (Keycloak's delete_account action), so the
         phone opens that page in the browser sheet and, when the sheet closes,
         asks the realm whether this session still exists. A deleted user has no
         session, the refresh is refused, and the phone forgets its tokens. A
         person who only looked and closed the sheet refreshes fine and stays
         signed in. Without a refresh token there is nothing to ask, so the
         answer is unknown rather than guessed. */
      deleteAccount: async () => {
        await ready;
        /* Two routes, native first. Control plane 0.2.20 added DELETE
           /api/auth/me: the person types the address on the account, the
           gateway cancels the subscription (keeping the Stripe customer),
           removes the account's rows and deletes the Crowe ID, and the phone
           forgets its tokens. An older gateway answers 404 and the
           account-console route below takes over, so the app never depends
           on the deploy having landed. Without a way to ask for the typed
           address (no prompt in this webview, or in the test harness) the
           console route is used too: deletion is never attempted unconfirmed.
           The gateway refuses protected accounts with 403 and a message; that
           message is shown and nothing else happens. */
        const canPrompt = typeof window.prompt === "function";
        let u = currentUser();
        if (u && u.email && canPrompt) {
          if (u.exp && u.exp * 1000 < Date.now() + 60000) { await refreshToken(); u = currentUser() || u; }
          const typed = window.prompt(`Type ${u.email} to delete this Crowe ID and everything stored under it. This cannot be undone.`);
          if (typed === null || typed === undefined) return { opened: false, deleted: false, error: "Not deleted." };
          if (String(typed).trim().toLowerCase() !== String(u.email).toLowerCase()) return { opened: false, deleted: false, error: "Not deleted: the email did not match." };
          let res = null;
          try {
            res = await fetch(`${base()}/api/auth/me`, { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` }, body: JSON.stringify({ confirm: String(typed).trim() }) });
          } catch { res = null; }
          if (res && res.status !== 404) {
            if (!res.ok) {
              const d = await Promise.resolve(res.json ? res.json() : {}).catch(() => ({}));
              const detail = d && d.detail; const msg = detail && (detail.message || (typeof detail === "string" ? detail : "")) || d && d.error || "";
              return { opened: false, deleted: false, error: msg || `Deletion failed (${res.status})` };
            }
            await forgetDeletedAccount();
            return { opened: false, deleted: true };
          }
          // 404 or unreachable: the gateway predates 0.2.20, use the console.
        }
        const url = `${CROWE_ID}/account/`;
        const Browser = plugin("Browser");
        if (!Browser) { window.open(url, "_blank", "noopener"); return { opened: true, deleted: null }; }
        return new Promise((resolve) => {
          let handle = null, settled = false;
          const finish = async () => {
            if (settled) return;
            settled = true;
            try { if (handle) handle.remove(); } catch { /* listener already gone */ }
            if (!config.refreshToken) { resolve({ opened: true, deleted: null }); return; }
            const alive = await refreshToken();
            if (alive) { resolve({ opened: true, deleted: false }); return; }
            await forgetDeletedAccount();
            resolve({ opened: true, deleted: true });
          };
          // Promise.resolve for the same reason as in signIn: the injected
          // bridge returns the handle synchronously, the JS package a promise.
          Promise.resolve(Browser.addListener("browserFinished", finish)).then((h) => { handle = h; }).catch(() => {});
          Browser.open({ url, presentationStyle: "popover" }).catch(() => finish());
        });
      },
      status: async () => {
        await ready;
        let u = currentUser();
        if (u && u.exp) {
          const expMs = u.exp * 1000, now = Date.now();
          if (expMs < now) { const t = await refreshToken(); u = t ? currentUser() : null; }
          else if (expMs < now + 60000) { refreshToken(); }
        }
        return { user: u };
      },
    },
    license: {
      status: licenseStatus,
      select: async (workspaceId) => {
        if (typeof workspaceId !== "string" || workspaceId.length > 200) return { error: "Invalid workspace" };
        await saveConfig({ licenseWorkspaceId: workspaceId });
        return { ok: true, selectedWorkspaceId: workspaceId };
      },
      billing: async (options) => {
        const generation = authGeneration;
        const emailVerification = options?.emailVerification === true;
        const result = emailVerification ? null : await licensedFetch("/api/billing/portal/self", "POST");
        if (generation !== authGeneration) return { error: "Signed out before billing opened." };
        const portal = emailVerification ? { url: window.CroweBillingPortal.EMAIL_LOGIN } : window.CroweBillingPortal.result(result);
        if (portal.error) return portal;
        try {
          const Browser = plugin("Browser");
          if (Browser) await Browser.open({ url: portal.url });
          else window.open(portal.url, "_blank", "noopener");
          return { ok: true };
        } catch { return { error: "The billing browser could not be opened. Try again." }; }
      },
    },

    /* The member's own plan, and the way up.

       Parity with the desktop bridge (scripts/test-mobile-bridge.js requires
       every desktop method to exist here). plan and refresh are the token's
       own claim. catalog reads the crowe-checkout Worker's ladder, the ONLY
       source of a price this build shows; the Worker's allow-list carries the
       phone's origin (app.crowelogic.com) since 2026-10-04, as the crowe-ai
       Worker does.

       checkout opens Stripe in the system browser, not in the webview. Since
       May 2025 an iOS app on the United States storefront may link out to buy
       on the web without a commission or a mandated sheet (Epic v. Apple,
       guideline 3.1.1 as amended); elsewhere, and on Android where Play's
       rules differ, selling a digital subscription is the store's business
       through its own purchase API, and the method refuses the way it did
       before. The storefront is the one StoreKit reports (CroweStore), which
       is what the US carve-out turns on; plan() carries it as buyHere so the
       UI draws no upgrade button or web price where a sale may not happen.
       The tier arrives on the next token refresh, which the foreground
       listener forces when the app comes back after a checkout was opened. */
    billing: {
      plan: async () => {
        await ready;
        const u = currentUser();
        const tier = u ? String(u.tier || "") : "";
        // buyHere: whether this install may show a web upgrade at all.
        return { email: u ? u.email : "", tier, known: Boolean(u), paid: PAID_TIERS.includes(tier.toLowerCase()), buyHere: await externalPurchaseAllowed() };
      },
      catalog: async () => {
        let r;
        try { r = await fetch(`${CHECKOUT_URL}/v1/catalog`, { headers: { accept: "application/json" } }); }
        catch { return { error: "The plan list is not answering" }; }
        if (!r.ok) return { error: `The plan list answered ${r.status}` };
        const cat = await r.json().catch(() => null);
        if (!cat || !Array.isArray(cat.ladder)) return { error: "The plan list is unreadable" };
        return { ladder: cat.ladder };
      },
      checkout: async (slug) => {
        await ready;
        const u = currentUser();
        if (!u || !u.email) return { ok: false, error: "Sign in with your Crowe ID first; the plan goes on that account." };
        if (!(await externalPurchaseAllowed())) {
          return { ok: false, error: "Plans are not sold in the phone app in your region. The plan on your Crowe ID reaches this phone on its next sign-in." };
        }
        const want = String(slug || "pro").toLowerCase();
        if (!/^[a-z0-9-]{1,32}$/.test(want)) return { ok: false, error: "That plan is not one this app can open." };
        let r;
        try {
          r = await fetch(`${CHECKOUT_URL}/v1/checkout`, {
            method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ slug: want, email: u.email }),
          });
        } catch (e) { return { ok: false, error: "Checkout is not answering. Try again in a moment." }; }
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.url) return { ok: false, error: d.error || `Checkout answered ${r.status}` };
        let url; try { url = new URL(d.url); } catch { return { ok: false, error: "Checkout returned an unreadable URL" }; }
        // pay.crowelogic.com is the live account's Stripe custom domain; live
        // sessions come back on it, not on checkout.stripe.com.
        const stripeHost = /(^|\.)stripe\.com$/.test(url.hostname) || url.hostname === "pay.crowelogic.com";
        if (url.protocol !== "https:" || !stripeHost) return { ok: false, error: "Checkout returned a URL that is not Stripe's" };
        checkoutOpenedAt = Date.now();
        const Browser = plugin("Browser");
        if (Browser) await Browser.open({ url: url.href }).catch(() => {});
        else window.open(url.href, "_blank", "noopener");
        // The caller must not navigate the webview to it; opened is the result.
        return { ok: true, opened: true };
      },
      refresh: async () => {
        await ready;
        const t = await refreshToken();
        const u = currentUser();
        const tier = u ? String(u.tier || "") : "";
        return { ok: Boolean(t), plan: { email: u ? u.email : "", tier, known: Boolean(u), paid: PAID_TIERS.includes(tier.toLowerCase()) } };
      },
    },

    /* Authority gates from the person's computer. decide() echoes back the
       evidence_hash of the gate the person was shown; the relay refuses an
       approval for anything else. Outcomes: ok (this answer won), 409 (already
       answered, `gate` says how), 410 (expired). */
    gates: {
      list: async () => {
        const r = await gatesCall("GET", "/v1/gates?status=pending");
        const gates = r.status === 200 && r.data && Array.isArray(r.data.gates) ? r.data.gates : [];
        return { ok: r.status === 200, status: r.status, gates, signedIn: r.status !== 401 };
      },
      decide: async (id, decision, evidence_hash) => {
        const d = decision === "approve" ? "approve" : "deny";
        const body = { decision: d, via: "phone" };
        if (evidence_hash) body.evidence_hash = String(evidence_hash);
        const r = await gatesCall("POST", `/v1/gates/${encodeURIComponent(String(id))}/decision`, body);
        const data = r.data || {};
        if (r.status === 200) return { ok: true, status: 200, gate: data.gate || data };
        return { ok: false, status: r.status, error: data.error || (r.status ? "" : "unreachable"), gate: data.gate || null };
      },
    },

    /* The paired machine. `pair` takes the token but nothing ever hands it
       back: status reports whether the machine answers, not what it was told.
       A phone is lost more often than a laptop, and a token that can be read
       out of a settings pane is a token that leaves with it. */
    remote: {
      status: async () => { await ready; return remoteStatus(); },
      pair: async ({ url, token } = {}) => {
        await ready;
        let clean = String(url || "").trim().replace(/\/$/, "");
        if (clean) {
          const where = pairAddress(clean);
          if (where.error) return { error: where.error };
          clean = where.url;
        }
        const patch = { remoteUrl: clean };
        // Same rule Settings uses for the Crowe ID token: blank means keep the
        // current one, so re-saving the address does not silently unpair.
        if (typeof token === "string" && token !== "") patch.remoteToken = token;
        if (!clean) patch.remoteToken = "";           // clearing the host clears the credential
        await saveConfig(patch);
        announceRemote();
        return { ok: true, ...(await remoteStatus()) };
      },
      /* The Crowe cloud computer, paired with the signed-in Crowe ID. The
         computer mints a machine token for this phone (kept like any other
         pairing token, never shown) and checks the plan; nothing is typed. */
      pairCloud: async () => {
        await ready;
        if (!config.token) return { error: 'Sign in with Crowe ID first.' };
        const generation = authGeneration, subject = decodeJwt(config.token)?.sub;
        const call = () => nativePost(`${CLOUD_COMPUTER}/v1/pair`, { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
          JSON.stringify({ label: PLATFORM === "android" ? "android" : "iphone" }));
        let r;
        try {
          r = await call();
          if (r && r.status === 401 && await refreshToken()) r = await call();
        } catch { return { error: "The Crowe cloud computer did not answer. Try again in a moment." }; }
        if (!r) return { error: "the cloud computer needs the installed app" };
        let data = null;
        try { data = JSON.parse(r.text || "null"); } catch { /* reported below */ }
        if (r.status === 402) return { error: (data && data.detail) || "The cloud computer needs a Pro plan or higher.", upgrade: true };
        if (r.status === 401) return { error: "Your Crowe ID sign-in has expired. Sign in again and the cloud computer reconnects." };
        if (!r.ok || !data || !data.token) return { error: (data && data.detail) || `pairing failed (HTTP ${r.status})` };
        if (generation !== authGeneration || !config.token || decodeJwt(config.token)?.sub !== subject) return { error: "Sign-in changed before pairing finished." };
        const where = pairAddress(data.url || CLOUD_COMPUTER);
        if (where.error || where.url !== CLOUD_COMPUTER) return { error: "the cloud computer answered with an unexpected address" };
        await saveConfig({ remoteUrl: CLOUD_COMPUTER, remoteToken: String(data.token) });
        announceRemote();
        return { ok: true, cloud: true, ...(await remoteStatus()) };
      },
      unpairCloud: async () => {
        await ready;
        if (config.token) {
          try {
            await CapHttp.request({ url: `${CLOUD_COMPUTER}/v1/pair`, method: "DELETE", headers: { Authorization: `Bearer ${config.token}` }, responseType: "text", connectTimeout: 8000, readTimeout: 8000 });
          } catch { /* still forget it locally below */ }
        }
        if (isCloudRemote()) { await saveConfig({ remoteUrl: "", remoteToken: "" }); announceRemote(); }
        return { ok: true };
      },
      // This phone's receipts from the paired machine: what it ran, read,
      // wrote, and was refused. Read-only, and the machine filters to this
      // device's own lines.
      activity: async (limit = 30) => {
        await ready;
        if (!remoteBase()) return { error: "no machine is paired" };
        const r = await remoteCall("/audit", { limit }, "activity");
        if (r.error) return /no \/audit endpoint/.test(r.error) ? { error: "Update Crowe Logic on your computer to see its activity here.", outdated: true } : r;
        return { ok: true, device: (r.data && r.data.device) || "", entries: (r.data && r.data.entries) || [] };
      },
      run: async (command, cwd) => {
        await ready;
        if (config.autonomy !== "execute") {
          return { error: `running commands needs the Execute tier; this turn is ${config.autonomy}` };
        }
        const r = await remoteCall("/run", { command: String(command || ""), cwd: cwd || undefined, timeout: 60 }, "the command");
        return r.error ? { error: r.error } : { ok: true, ...r.data };
      },
    },

    /* The desktop hosts a companion for a phone to drive. A phone is the other
       end of that wire and cannot be both — iOS will not let this process fork
       a shell to lend, and a phone has no stable address to be found at. So
       these refuse rather than pretend, and point at the half that does exist:
       remote.pair, above, is how this device joins someone else's companion. */
    /* Crowe Sense from the phone: the relay, read with this device's own Crowe
       ID. No direct source, since a phone leaves the tailnet the moment it
       leaves the building; and no writes into the phone's grow log, which
       stays what the grower typed on it. */
    sense: {
      status: async () => {
        const cfg = await senseConfig();
        if (cfg.source === "off") return { config: cfg, health: null, lastPoll: 0, lastError: "", stale: false, running: false };
        try {
          const headers = { accept: "application/json" };
          if (config.token) headers.Authorization = `Bearer ${config.token}`;
          const r = await fetch(`${cfg.relay}/v1/nodes/${encodeURIComponent(cfg.node)}/health`, { headers });
          if (!r.ok) return { config: cfg, health: null, lastPoll: Date.now(), lastError: `The Crowe Sense relay answered ${r.status}.`, stale: true, running: false };
          const health = await r.json();
          const age = Number(health && health.age_s);
          return { config: cfg, health, lastPoll: Date.now(), lastError: "", stale: !Number.isFinite(age) || age > 180, running: false };
        } catch (e) {
          return { config: cfg, health: null, lastPoll: Date.now(), lastError: String((e && e.message) || e), stale: true, running: false };
        }
      },
      configure: async (patch) => {
        const cur = await senseConfig();
        const next = { ...cur, ...(patch || {}) };
        await store.set("sense", { source: next.source === "off" ? "off" : "cloud", node: String(next.node || "").trim().toLowerCase(), relay: String(next.relay || SENSE_RELAY).replace(/\/+$/, "") || SENSE_RELAY });
        return { config: await senseConfig(), health: null, lastPoll: 0, lastError: "", stale: false, running: false };
      },
      onChange: () => () => {},
    },
    companion: {
      status: async () => ({ running: false, host: null, port: 0, tailscale: null, paired: remoteConfigured(),
                             error: "A phone cannot host the companion. It joins one: Settings → Remote machine." }),
      start: async () => ({ error: "A phone cannot host a shell for another device. Run the companion on the desktop app and scan its code from here." }),
      stop: async () => ({ running: false }),
      rotate: async () => ({ error: "There is no companion token on this device; the machine you paired with owns it." }),
      devices: async () => [],
      addDevice: async () => ({ error: "The desktop app mints device codes. This is the device that scans one." }),
      revokeDevice: async () => ({ error: "Revoke a device from the machine it was paired with." }),
      setTerminal: async () => ({ error: "Grant terminal access on the machine this phone is paired with." }),
      audit: async () => [],
      pairSvg: async () => ({ error: "The desktop app draws the pairing code. This is the device that scans it." }),
      onEvent: () => noop(),
    },

    // No edit or approval gate can fire on this device: the tools that would
    // raise one do not exist here. The methods stay so the renderer's handlers
    // resolve, and answer the only truthful thing.
    edit: { decide: () => ({ ok: false, error: NO_WORKSPACE() }) },
    approval: { decide: () => ({ ok: false, error: NO_WORKSPACE() }) },

    pty: {
      start: () => ({ error: NO_SHELL() }),
      input: () => {}, reclaim: () => {}, resize: () => {},
      close: () => ({ ok: true }),
      onData: noop,
      onEngine: noop,
    },
    fs: {
      list: () => ({ cwd: "", entries: [], error: NO_WORKSPACE() }),
      read: () => ({ error: NO_WORKSPACE() }),
      walk: () => [],
      pick: () => [],
      readContext: () => [],
    },
    git: {
      status: () => ({ repo: false, cwd: "", error: NO_WORKSPACE() }),
      diff: () => NO_WORKSPACE(),
      stage: () => ({ error: NO_WORKSPACE() }), unstage: () => ({ error: NO_WORKSPACE() }),
      commit: () => ({ error: NO_WORKSPACE() }), log: () => [], branches: () => [],
      checkout: () => ({ error: NO_WORKSPACE() }), pull: () => ({ error: NO_WORKSPACE() }),
      push: () => ({ error: NO_WORKSPACE() }),
    },
    // Local checkouts live on the desktop, and so does the GitHub plugin's
    // token. The phone lists none and says why, in git's own shapes.
    repos: {
      recent: async () => [],
      open: async () => ({ error: NO_WORKSPACE() }),
      pick: async () => ({ error: NO_WORKSPACE() }),
      forget: async () => ({ ok: true }),
      remote: async () => ({ cwd: "", repo: false, remote: null, error: NO_WORKSPACE() }),
      githubStatus: async () => ({ configured: false }),
      githubRepos: async () => ({ configured: false, repos: [], error: NO_WORKSPACE() }),
      githubWork: async () => ({ configured: false, error: NO_WORKSPACE() }),
      clone: async () => ({ error: NO_WORKSPACE() }),
    },

    sessions: {
      list: async () => (await sessionIndex()).map((s) => ({ ...s, current: s.id === currentSession })),
      load: async (id) => {
        const d = await store.get(`session:${id}`);
        if (!d) return { error: "no such session" };
        currentSession = id;
        return { messages: d.messages || [], title: d.title, name: d.name || "", brief: d.brief || "", model: d.model || "" };
      },
      new: () => { currentSession = newSessionId(); return { id: currentSession }; },
      // Name and brief for a session, before or after it has messages. Same
      // allowlist and caps as main.js and web-bridge.js, which the parity test
      // holds; a session that is only an id so far gets a record here.
      update: (id, patch) => withSessionWrite(async () => {
        const sid = String(id || currentSession || newSessionId());
        const fields = {};
        for (const [key, cap] of [["name", 80], ["brief", 4000], ["model", 160]]) {
          if (patch && Object.prototype.hasOwnProperty.call(patch, key)) fields[key] = String(patch[key] == null ? "" : patch[key]).slice(0, cap);
        }
        const prior = (await store.get(`session:${sid}`)) || { id: sid, title: "Untitled", updatedAt: Date.now(), messages: [] };
        const next = { ...prior, ...fields, id: sid, updatedAt: Date.now() };
        if (!await store.set(`session:${sid}`, next)) return { ok: false, error: "Could not save this conversation." };
        const index = (await sessionIndex()).filter((s) => s.id !== sid);
        index.unshift({ id: sid, title: next.title, name: next.name || "", model: next.model || "", updatedAt: next.updatedAt });
        await store.set("sessions", index.slice(0, 200));
        if (!currentSession) currentSession = sid;
        return { ok: true, id: sid, name: next.name || "", brief: next.brief || "", model: next.model || "" };
      }),
      delete: (id) => withSessionWrite(async () => {
        await store.remove(`session:${id}`);
        await store.set("sessions", (await sessionIndex()).filter((s) => s.id !== id));
        if (currentSession === id) currentSession = null;
        return { ok: true };
      }),
    },

    grow: {
      list: (type) => growRead(String(type || "")),
      save: (type, record) => {
        const v = GROW.growValidate(String(type || ""), record || {});
        return v.ok ? growWrite(type, v.record) : Promise.resolve({ ok: false, error: v.error });
      },
      delete: async (type, id) => {
        const t = String(type || "");
        if (!GROW.GROW_TYPES.has(t)) return { ok: false, error: "unknown record type" };
        await store.set(growKey(t), (await growRead(t)).filter((r) => r && r.id !== id));
        return { ok: true };
      },
      // The desktop writes a trace to a file the user picks. A phone has no such
      // dialog, so the trace goes to the share sheet — mail it, message it, drop
      // it in Files — and falls back to the clipboard when sharing is refused.
      export: async (name, text) => {
        const Share = plugin("Share");
        if (Share) {
          try { await Share.share({ title: name, text, dialogTitle: "Export lot trace" }); return { ok: true, shared: true }; }
          catch { /* the user dismissed the sheet, or the plugin is not installed */ }
        }
        try { await navigator.clipboard.writeText(text); return { ok: true, copied: true }; }
        catch { return { ok: false, error: "This device would not share or copy the trace." }; }
      },
    },

    /* 1.1: what the phone does when nobody is chatting. Reminders ride the
       system's local notifications (the plugin owns permission and delivery);
       the camera roll keeps each photo check's verdict so Home and the Camera
       tab can show what was looked at, when, and against which lot. Both live
       in Preferences beside the grow log and never leave the phone. */
    reminders: {
      list: async () => ((await store.get("reminders")) || []).filter((r) => r && r.at > Date.now() - 7 * 86400000).sort((a, b) => a.at - b.at),
      add: async ({ lot, title, body, at } = {}) => {
        const when = Number(at);
        if (!Number.isFinite(when) || when < Date.now()) return { ok: false, error: "the reminder time is in the past" };
        // int32, as the notification plugin requires; seconds plus a nonce keeps two taps apart.
        const id = (Math.floor(Date.now() / 1000) % 2000000000) + Math.floor(Math.random() * 1000);
        const rec = { id, lot: String(lot || "").slice(0, 40), title: String(title || "Crowe Logic").slice(0, 80), body: String(body || "").slice(0, 200), at: when, createdAt: Date.now() };
        const LN = plugin("LocalNotifications");
        if (LN) {
          let perm = { display: "denied" };
          try { perm = await LN.checkPermissions(); if (perm.display !== "granted") perm = await LN.requestPermissions(); }
          catch (e) { return { ok: false, error: "notifications: " + String(e && e.message || e).slice(0, 80) }; }
          if (perm.display !== "granted") return { ok: false, error: "Allow notifications for Crowe Logic in Settings to get reminders" };
          try { await LN.schedule({ notifications: [{ id, title: rec.title, body: rec.body, schedule: { at: new Date(when), allowWhileIdle: true }, extra: { lot: rec.lot } }] }); }
          catch (e) { return { ok: false, error: "schedule: " + String(e && e.message || e).slice(0, 80) }; }
        }
        const all = ((await store.get("reminders")) || []).filter((r) => r && r.id !== id);
        all.push(rec);
        await store.set("reminders", all.slice(-200));
        return { ok: true, reminder: rec, native: Boolean(LN) };
      },
      // What the system still holds for this app, so Diagnostics can show that
      // iOS accepted a reminder and not only that Preferences kept a row.
      // Pending is scheduling, not delivery: the one-minute test in Settings is
      // what proves a notification reaches the lock screen.
      pending: async () => {
        const LN = plugin("LocalNotifications");
        if (!LN || typeof LN.getPending !== "function") return { native: false, notifications: [] };
        try {
          const r = await LN.getPending();
          const list = (r && r.notifications) || [];
          return { native: true, notifications: list.map((n) => ({ id: n.id, title: String(n.title || ""), at: n.schedule && n.schedule.at ? new Date(n.schedule.at).getTime() : null })).sort((a, b) => (a.at || 0) - (b.at || 0)) };
        } catch (e) { return { native: true, notifications: [], error: String(e && e.message || e).slice(0, 80) }; }
      },
      remove: async (id) => {
        const LN = plugin("LocalNotifications");
        if (LN) { try { await LN.cancel({ notifications: [{ id: Number(id) }] }); } catch { /* fired already, or never scheduled */ } }
        await store.set("reminders", ((await store.get("reminders")) || []).filter((r) => r && r.id !== Number(id)));
        return { ok: true };
      },
    },
    camera: {
      list: async () => ((await store.get("camera-roll")) || []).slice().reverse(),
      add: async ({ lot, verdict, thumb } = {}) => {
        const ok = typeof thumb === "string" && thumb.startsWith("data:image/") && thumb.length < 120000;
        const rec = { id: "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6), ts: Date.now(), lot: String(lot || "").slice(0, 40), verdict: String(verdict || "").slice(0, 400), thumb: ok ? thumb : "" };
        const roll = (await store.get("camera-roll")) || [];
        roll.push(rec);
        await store.set("camera-roll", roll.slice(-60));
        return { ok: true, entry: rec };
      },
    },

    diag: {
      list: async () => { if (!diagBuf) diagBuf = (await store.get("diag")) || []; return diagBuf.slice().reverse(); },
      clear: async () => { diagBuf = []; await store.set("diag", []); return { ok: true }; },
      note: (kind, detail) => diag(kind, detail),
    },

    onBrowserNavigate: noop,
    onMenuAction: noop,

    catalog: {
      get: async () => {
        await ready;
        if (!catalogCache.models.length) {
          const cached = await store.get("catalog");
          if (cached && Array.isArray(cached.models)) catalogCache = cached;
          await fetchCatalog();
        } else if (Date.now() - catalogCache.at > 3600000) await fetchCatalog();
        return { models: catalogCache.models, at: catalogCache.at, resolved: resolveRoles(), defaultModel: config.model || "crowelm" };
      },
    },

    /* The store, not electron-updater, decides when this app updates.
       "idle" is the desktop's own word for an app with nothing to report, and
       it is what the update banner checks for before staying hidden — a status
       of its own invention ("store") slipped past every branch in
       renderRefresh() and drew an empty gold banner across the top of the app
       on first launch. The note travels with it for anything that asks. */
    update: {
      check: updateState,
      download: updateState,
      install: updateState,
      state: updateState,
      onChange: noop,
    },

    // Plugins are stdio MCP servers the desktop spawns. A phone cannot spawn a
    // process, so the manifest is not even fetched: an empty list renders the
    // Settings section's own empty state.
    plugins: {
      list: () => [],
      enable: () => ({ error: "Plugins run MCP servers as local processes, which mobile does not allow." }),
      disable: () => ({ ok: true }),
    },

    /* Rooms are desktop-only, and refuse rather than being absent.

       A room runs several harness turns at once against one workspace, with a
       git worktree per writing agent. The phone has no workspace and cannot
       fork a process; what it has is a paired desktop, and driving a room there
       is a companion endpoint that does not exist yet.

       Absent is not an option even so: the phone ships the desktop renderer
       unmodified, so a rooms surface calling into a missing namespace would be
       a TypeError at a tap. Every method answers in the shape its caller
       expects - a list is an empty list, an action is a stated reason - which
       is the same contract the plugin and git refusals above keep. */
    rooms: window.CroweLocalRooms && window.CroweRooms ? window.CroweLocalRooms.create({
      read: async () => (await store.get("rooms")) || [],
      write: async records => { if (!await store.set("rooms", records)) throw new Error("Room storage could not be saved. Autopilot stopped."); },
      catalog: async () => { await ready; if (config.token && !catalogCache.models.length) await fetchCatalog(); return catalogCache.models; },
      chat: async (model, messages, signal) => gatewayChat(messages, [], signal, model),
      emit,
    }) : {
      agents: async () => ({ agents: [], templates: [] }), list: async () => [],
      create: async () => ({ error: "Room engine is missing; rebuild the mobile payload." }),
      onChanged: () => () => {}, onOpen: () => () => {},
    },

    keys: {
      // { encrypted, providers } — not the bare array keyStatus() returns. The
      // Key Manager reads result.providers, and a list that answered with the
      // array drew the section with its heading, its badge and no rows at all.
      // encrypted is false and says so: Preferences is private app storage, not
      // the OS keychain safeStorage gives the desktop.
      list: async () => { await ready; return { encrypted: false, providers: keyStatus() }; },
      set: async (provider, key) => {
        if (!KEY_PROVIDERS[provider] || typeof key !== "string" || !key.trim()) return { error: "Invalid provider or key" };
        const keys = { ...(config.keys || {}) };
        keys[provider] = { value: key.trim(), updatedAt: Date.now() };
        await saveConfig({ keys });
        return { ok: true, providers: keyStatus() };
      },
      remove: async (provider) => {
        const keys = { ...(config.keys || {}) };
        delete keys[provider];
        await saveConfig({ keys });
        return { ok: true, providers: keyStatus() };
      },
      test: async (provider) => {
        const spec = KEY_PROVIDERS[provider];
        const entry = (config.keys || {})[provider];
        if (!spec || !entry?.value) return { ok: false, error: "no key set" };
        const headers = spec.header === "Bearer"
          ? { Authorization: `Bearer ${entry.value}` }
          : { "x-api-key": entry.value, "anthropic-version": "2023-06-01" };
        try {
          const r = await fetch(spec.url, { headers });
          const healthy = r.ok;
          const keys = { ...(config.keys || {}) };
          keys[provider] = { ...entry, testedAt: Date.now(), healthy };
          await saveConfig({ keys });
          return { ok: healthy, status: r.status, error: healthy ? "" : "Provider rejected the credential", providers: keyStatus() };
        } catch { return { ok: false, error: "the provider could not be reached from this device", providers: keyStatus() }; }
      },
    },

    operator: {
      /* No panel reads this any more (Operator Control was removed); it stays
         so the bridge keeps the desktop preload's shape, and stopAll is still
         the one call that halts every run on the phone. */
      status: () => {
        const host = remoteBase().replace(/^https?:\/\//, "").replace(/:\d+$/, "");
        return {
          app: "running", agents: runs.size, agentIds: [...runs.keys()], terminalIds: [],
          "paired machine": remoteConfigured() ? host : "none. Pair in Settings",
          autonomy: config.autonomy || "edit", version: BUILD.version,
          platform: PLATFORM === "ios" ? "iOS" : PLATFORM === "android" ? "Android" : "browser",
        };
      },
      stopAll: () => { window.CroweLocalRooms?.stopAll(); for (const r of runs.values()) { r.aborted = true; try { r.controller?.abort(); } catch { /* already finished */ } } return { ok: true }; },
    },

    getConfig: async () => { await ready; return publicConfig(); },
    setConfig: async (patch) => { await ready; await saveConfig(patch || {}); return publicConfig(); },
  });

  /* ─── Boot defaults the renderer reads before mobile-ui.js exists ──────────
     Both of these are localStorage keys renderer.js consults while it builds
     the shell, which is over before the phone chrome loads. Seeded only when
     the user has no preference of their own, so neither one overrides a choice.

     The workspace deck defaults to a terminal — reasonable on a workstation,
     and on a phone it opened the Panels tab onto a dead pane whose toolbar
     offered to restart a shell that had never started. So the phone's deck
     starts empty, and holds what the phone opens into it (a cloud browser,
     a conversation).

     The rail defaults to open, which on a phone is a drawer across the app.
     Collapsing it here rather than from mobile-ui means it is never painted
     open and then shut in front of the user. */
  try {
    if (!localStorage.getItem("crowe-workspace-panels")) {
      localStorage.setItem("crowe-workspace-panels", JSON.stringify({ layout: "stack", panels: [] }));
    }
    if (!localStorage.getItem("crowe-sidebar")) localStorage.setItem("crowe-sidebar", "collapsed");
  } catch { /* a webview with storage disabled still boots, just without the defaults */ }

  // Warm the catalog so the first Home render has models in it, and so routing
  // is not stuck on the default model for the first turn of the session.
  ready.then(() => { if (config.token) fetchCatalog(); });
})();
