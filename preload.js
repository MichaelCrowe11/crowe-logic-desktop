// Crowe Logic desktop — preload. Safe, explicit surface for the renderer.
const { contextBridge, ipcRenderer } = require("electron");

// The spaces this build ships with, or null for all of them. Handed over in
// argv rather than fetched over IPC because the rail is wired before any
// promise could settle, and a tab that appears and then vanishes looks broken -
// see installSpaces() in main.js. A sandboxed preload has no fs and no
// userData, but it does get process.argv.
const SPACES_FLAG = "--crowe-spaces=";
const INSTALL_SPACES = (() => {
  const arg = (process.argv || []).find((a) => a.startsWith(SPACES_FLAG));
  if (!arg) return null;
  const ids = arg.slice(SPACES_FLAG.length).split(",").filter(Boolean);
  return ids.length ? ids : null;
})();

const EDITION = (() => {
  const arg = (process.argv || []).find(a => a.startsWith("--crowe-edition="));
  try { return Object.freeze(JSON.parse(arg.slice("--crowe-edition=".length))); }
  catch { return Object.freeze({ id: "desktop", productName: "Crowe Logic", allowedSpaces: ["chat", "projects"], defaultSpaces: ["chat", "projects"], landingSpace: "chat", capabilities: { grow: false, farm: false, sense: false }, legacyAccess: false }); }
})();

// Store-governed build (Mac App Store). Purchase paths are not exposed there:
// App Store guideline 3.1.1 requires Apple's in-app purchase for digital
// plans, so the store build neither sells nor links to a checkout.
const STORE_GOVERNED = (process.argv || []).includes("--crowe-store=mas");

// Keep the farm contract even when Electron rejects before a handler runs.
async function farmInvoke(channel, ...args) {
  try {
    const result = await ipcRenderer.invoke(channel, ...args);
    if (result && ((result.ok === true && Object.hasOwn(result, "data")) || (result.ok === false &&
        typeof result.error?.code === "string" && typeof result.error?.message === "string"))) return result;
    throw new Error("Invalid farm response");
  } catch {
    if (channel === "crowe:transfer:request" && args[0] === "notebook.import") {
      return { ok: false, error: { code: "WRITE_OUTCOME_UNKNOWN", state: "recovery-required", message: "The notebook import result is unknown. Preserve both profiles. Restart Mycology to reconcile the transfer receipt before retrying; never empty the destination." } };
    }
    const mayHaveWritten = (channel === "crowe:farm:request" &&
      !["snapshot", "recall", "audit", "backup.export"].includes(args[0]));
    return { ok: false, error: mayHaveWritten
      ? { code: "WRITE_OUTCOME_UNKNOWN", message: "The farm write result is unknown. Restart the app and inspect records before retrying. Reuse the same shipment request ID." }
      : { code: "UNAVAILABLE", message: "Farm storage is unavailable. Restart the desktop app." } };
  }
}

contextBridge.exposeInMainWorld("crowe", {
  installSpaces: INSTALL_SPACES,
  edition: EDITION,
  editionAccess: {
    enterLegacy: () => farmInvoke("crowe:edition:legacy-enter"),
    leaveLegacy: () => farmInvoke("crowe:edition:legacy-leave"),
    openWorkbench: () => farmInvoke("crowe:edition:workbench"),
  },
  imports: {
    request: async (action, payload = {}) => {
      try {
        const result = await ipcRenderer.invoke("crowe:imports:request", action, payload);
        if (result?.ok === true && Object.hasOwn(result, "data")) return result;
        if (result?.ok === false && typeof result.error?.code === "string" && typeof result.error?.message === "string") return result;
        throw new Error("Invalid import response");
      } catch {
        return { ok: false, error: { code: "WRITE_OUTCOME_UNKNOWN", message: "The staging outcome is unknown. Reload retained imports before retrying; shared staging must retain the original destination and request ID." } };
      }
    },
  },
  team: {
    request: async (action, payload = {}) => {
      try {
        const result = await ipcRenderer.invoke("crowe:team:request", action, payload);
        if (result?.ok === true && Object.hasOwn(result, "data")) return result;
        if (result?.ok === false && typeof result.error?.code === "string" && typeof result.error?.message === "string") return result;
        throw new Error("Invalid team response");
      } catch {
        return { ok: false, error: { code: "WRITE_OUTCOME_UNKNOWN", message: "The command outcome is unknown. Preserve the same request ID and content when retrying." } };
      }
    },
  },
  transfer: { request: (action, payload = {}) => farmInvoke("crowe:transfer:request", action, payload) },
  vision: {
    request: async (action, payload = {}) => {
      try {
        const result = await ipcRenderer.invoke("crowe:vision:request", action, payload);
        if (result?.ok === true && Object.hasOwn(result, "data")) return result;
        if (result?.ok === false && typeof result.error?.code === "string" && typeof result.error?.message === "string") return result;
        throw new Error("Invalid Vision response");
      } catch {
        return { ok: false, error: { code: action === "save" ? "WRITE_OUTCOME_UNKNOWN" : "UNAVAILABLE",
          message: action === "save" ? "Observation save outcome is unknown. Reconcile the same save key and digest; do not rerun Vision or save another note." : "Desktop Vision is unavailable. No automatic retry was made." } };
      }
    },
  },
  // Agentic loop: streams {assistant|tool_call|tool_result|edit_proposal|
  // approval_request|approval_expired|verdict|budget|retry|route|final|error}.
  agent: {
    run: (messages, id = "main", options = {}) => ipcRenderer.invoke("crowe:agent:run", { messages, id, ...options }),
    stop: (id = "main") => ipcRenderer.invoke("crowe:agent:stop", { id }),
    stopAll: () => ipcRenderer.invoke("crowe:agent:stop-all"),
    onEvent: (cb) => { const h = (_e, ev) => cb(ev); ipcRenderer.on("crowe:agent:event", h); return () => ipcRenderer.removeListener("crowe:agent:event", h); },
  },
  chat: (messages) => ipcRenderer.invoke("crowe:chat", { messages }),
  // Crowe ID sign-in (OAuth2 PKCE, browser-based).
  auth: {
    login: () => ipcRenderer.invoke("crowe:auth:login"),
    logout: () => ipcRenderer.invoke("crowe:auth:logout"),
    status: () => ipcRenderer.invoke("crowe:auth:status"),
  },
  license: {
    status: () => ipcRenderer.invoke("crowe:license:status"),
    billing: STORE_GOVERNED
      ? () => Promise.resolve({ error: "Manage your plan from your account on the web." })
      : () => ipcRenderer.invoke("crowe:license:billing"),
    select: (workspaceId) => ipcRenderer.invoke("crowe:license:select", { workspaceId }),
  },
  /* The member's own plan and the one ladder. `license` above is the
     workspace a paying account already has; this is how an account that does
     not pay yet becomes one. Same shape as the web bridge's `billing`, so
     renderer/plan.js is the same file's worth of logic on both surfaces, but
     `checkout` here opens the browser in the main process and reports that it
     opened rather than returning a URL for the renderer to navigate to. */
  // Absent in the store build, which makes renderer/plan.js stand down.
  billing: STORE_GOVERNED ? undefined : {
    plan: () => ipcRenderer.invoke("crowe:billing:plan"),
    catalog: () => ipcRenderer.invoke("crowe:billing:catalog"),
    checkout: (slug = "pro") => ipcRenderer.invoke("crowe:billing:checkout", { slug }),
    refresh: () => ipcRenderer.invoke("crowe:billing:refresh"),
  },
  storeGoverned: STORE_GOVERNED,
  // Approve/reject a proposed file edit.
  edit: { decide: (id, approved) => ipcRenderer.invoke("crowe:edit:decide", { id, approved }) },
  // Allow or deny an action that cannot be taken back (force-push, recursive
  // delete, publish, deploy). Separate from `edit`: that one reviews a diff,
  // this one decides whether the thing happens at all.
  approval: { decide: (id, approved) => ipcRenderer.invoke("crowe:approval:decide", { id, approved }) },
  // Real PTY terminal.
  pty: {
    start: (size) => ipcRenderer.invoke("crowe:pty:start", size),
    input: (id, data) => ipcRenderer.send("crowe:pty:input", { id, data }),
    resize: (size) => ipcRenderer.send("crowe:pty:resize", size),
    close: (id) => ipcRenderer.invoke("crowe:pty:close", { id }),
    onData: (cb) => { const h = (_e, payload) => cb(payload); ipcRenderer.on("crowe:pty:data", h); return () => ipcRenderer.removeListener("crowe:pty:data", h); },
  },
  fs: {
    list: (dir) => ipcRenderer.invoke("crowe:fs:list", dir),
    read: (p) => ipcRenderer.invoke("crowe:fs:read", p),
    walk: () => ipcRenderer.invoke("crowe:fs:walk"),
    pick: () => ipcRenderer.invoke("crowe:files:pick"),
    readContext: (paths) => ipcRenderer.invoke("crowe:files:read-context", paths),
  },
  // Version control (git, run in the workspace).
  git: {
    status: () => ipcRenderer.invoke("crowe:git:status"),
    diff: (path, staged) => ipcRenderer.invoke("crowe:git:diff", { path, staged }),
    stage: (path) => ipcRenderer.invoke("crowe:git:stage", { path }),
    unstage: (path) => ipcRenderer.invoke("crowe:git:unstage", { path }),
    commit: (message) => ipcRenderer.invoke("crowe:git:commit", { message }),
    log: () => ipcRenderer.invoke("crowe:git:log"),
    branches: () => ipcRenderer.invoke("crowe:git:branches"),
    checkout: (branch) => ipcRenderer.invoke("crowe:git:checkout", { branch }),
    pull: () => ipcRenderer.invoke("crowe:git:pull"),
    push: () => ipcRenderer.invoke("crowe:git:push"),
  },
  /* Repositories: the folders this app has opened, and what GitHub knows about
     the ones the plugin's token can see. `open` and `pick` change the
     workspace the way Settings does and record it; `clone` is a shell action
     and passes the same approval gate the agent's run_shell does. Reads only
     on the GitHub side: the token stays in main. */
  repos: {
    recent: () => ipcRenderer.invoke("crowe:repos:recent"),
    open: (path) => ipcRenderer.invoke("crowe:repos:open", { path }),
    pick: () => ipcRenderer.invoke("crowe:repos:pick"),
    forget: (path) => ipcRenderer.invoke("crowe:repos:forget", { path }),
    remote: () => ipcRenderer.invoke("crowe:repos:remote"),
    githubStatus: () => ipcRenderer.invoke("crowe:repos:github-status"),
    githubRepos: () => ipcRenderer.invoke("crowe:repos:github-repos"),
    githubWork: (owner, name) => ipcRenderer.invoke("crowe:repos:github-work", { owner, name }),
    clone: (owner, name) => ipcRenderer.invoke("crowe:repos:clone", { owner, name }),
  },
  // Conversation history (persisted on disk in the main process).
  sessions: {
    list: () => ipcRenderer.invoke("crowe:sessions:list"),
    load: (id) => ipcRenderer.invoke("crowe:sessions:load", id),
    new: () => ipcRenderer.invoke("crowe:sessions:new"),
    delete: (id) => ipcRenderer.invoke("crowe:sessions:delete", id),
    // A session's name and standing brief. The name replaces the auto title in
    // the rail; the brief rides every turn of that session as the persona.
    update: (id, patch) => ipcRenderer.invoke("crowe:sessions:update", { id, patch: patch || {} }),
  },
  /* Rooms: several named agents and the operator in one thread. A room is a
     session with a roster, so these sit beside sessions rather than replacing
     them, and `say` is the only one that spends money without being asked to -
     which is why `project` exists to price a round before it runs. */
  rooms: {
    councilState: (id) => ipcRenderer.invoke("crowe:rooms:council-state", { id }),
    councilStart: (id, spec) => ipcRenderer.invoke("crowe:rooms:council-start", { id, spec }),
    councilStop: (id, revoke = false) => ipcRenderer.invoke("crowe:rooms:council-stop", { id, revoke }),
    agents: () => ipcRenderer.invoke("crowe:rooms:agents"),
    list: () => ipcRenderer.invoke("crowe:rooms:list"),
    create: (opts) => ipcRenderer.invoke("crowe:rooms:create", opts || {}),
    load: (id) => ipcRenderer.invoke("crowe:rooms:load", { id }),
    delete: (id) => ipcRenderer.invoke("crowe:rooms:delete", { id }),
    join: (id, agentId) => ipcRenderer.invoke("crowe:rooms:join", { id, agentId }),
    leave: (id, agentId) => ipcRenderer.invoke("crowe:rooms:leave", { id, agentId }),
    setAgentModel: (id, agentId, model) => ipcRenderer.invoke("crowe:rooms:set-agent-model", { id, agentId, model }),
    say: (id, text) => ipcRenderer.invoke("crowe:rooms:say", { id, text }),
    critique: (id) => ipcRenderer.invoke("crowe:rooms:critique", { id }),
    revise: (id) => ipcRenderer.invoke("crowe:rooms:revise", { id }),
    project: (id, kind) => ipcRenderer.invoke("crowe:rooms:project", { id, kind }),
    // A room as a standing colleague: its brief and title, the read mark that
    // clears the rail's dot, a tap on one of a seat's options, a message carried
    // into another room, and the routines that let it speak first.
    update: (id, patch) => ipcRenderer.invoke("crowe:rooms:update", { id, patch: patch || {} }),
    markRead: (id) => ipcRenderer.invoke("crowe:rooms:mark-read", { id }),
    answer: (id, messageId, optionId) => ipcRenderer.invoke("crowe:rooms:answer", { id, messageId, optionId }),
    react: (id, messageId, kind) => ipcRenderer.invoke("crowe:rooms:react", { id, messageId, kind }),
    forward: (fromId, messageId, toId, to) => ipcRenderer.invoke("crowe:rooms:forward", { fromId, messageId, toId, to: to || null }),
    routineAdd: (id, spec) => ipcRenderer.invoke("crowe:rooms:routine-add", { id, spec: spec || {} }),
    routineUpdate: (id, routineId, patch) => ipcRenderer.invoke("crowe:rooms:routine-update", { id, routineId, patch: patch || {} }),
    routineRemove: (id, routineId) => ipcRenderer.invoke("crowe:rooms:routine-remove", { id, routineId }),
    routineRun: (id, routineId) => ipcRenderer.invoke("crowe:rooms:routine-run", { id, routineId }),
    // Main owns rooms and every window subscribes: a routine that posts with no
    // panel open still moves the rail, and a notification click opens the room.
    onChanged: (cb) => { const h = (_e, ev) => cb(ev); ipcRenderer.on("crowe:rooms:changed", h); return () => ipcRenderer.removeListener("crowe:rooms:changed", h); },
    onOpen: (cb) => { const h = (_e, ev) => cb(ev); ipcRenderer.on("crowe:rooms:open", h); return () => ipcRenderer.removeListener("crowe:rooms:open", h); },
  },
  // Desktop-local harvested lots, shipments, logs, and owner-reviewed documents.
  farm: {
    request: (action, payload = {}) => farmInvoke("crowe:farm:request", action, payload),
    legacyHarvests: () => farmInvoke("crowe:farm:legacy-harvests"),
  },
  // Cultivation records — blocks, flushes, contamination, environment, strains,
  // recipes, grow log. Persisted on disk in the main process, like sessions.
  grow: {
    list: (type) => ipcRenderer.invoke("crowe:grow:list", { type }),
    save: (type, record) => ipcRenderer.invoke("crowe:grow:save", { type, record }),
    delete: (type, id) => ipcRenderer.invoke("crowe:grow:delete", { type, id }),
    // Writes a lot trace to a file the user picks in the OS save dialog.
    export: (name, text) => ipcRenderer.invoke("crowe:grow:export", { name, text }),
  },
  // Crowe Sense: the paired node's health and config, and the switch that pairs
  // or unpairs it. Readings arrive in grow.list("env") as rows marked measured;
  // onChange fires when a poll wrote some, or when the node's status moved.
  sense: {
    status: () => ipcRenderer.invoke("crowe:sense:status"),
    configure: (patch) => ipcRenderer.invoke("crowe:sense:configure", patch),
    onChange: (cb) => { const h = (_e, ev) => cb(ev); ipcRenderer.on("crowe:sense:changed", h); return () => ipcRenderer.removeListener("crowe:sense:changed", h); },
  },
  // The phone companion: this app lending its shell, files and git to the
  // Crowe Logic app on a phone, over Tailscale. `pairSvg` returns finished
  // markup rather than the pairing URL, so the token is drawn on screen without
  // the renderer ever holding it as a string.
  companion: {
    status: () => ipcRenderer.invoke("crowe:companion:status"),
    start: () => ipcRenderer.invoke("crowe:companion:start"),
    stop: () => ipcRenderer.invoke("crowe:companion:stop"),
    rotate: () => ipcRenderer.invoke("crowe:companion:rotate"),
    devices: () => ipcRenderer.invoke("crowe:companion:devices"),
    addDevice: (name) => ipcRenderer.invoke("crowe:companion:addDevice", { name }),
    revokeDevice: (id) => ipcRenderer.invoke("crowe:companion:revokeDevice", { id }),
    audit: (limit) => ipcRenderer.invoke("crowe:companion:audit", { limit }),
    pairSvg: () => ipcRenderer.invoke("crowe:companion:pairSvg"),
    onEvent: (cb) => { const h = (_e, e) => cb(e); ipcRenderer.on("crowe:companion:event", h); return () => ipcRenderer.removeListener("crowe:companion:event", h); },
  },
  onBrowserNavigate: (cb) => { const h = (_e, url) => cb(url); ipcRenderer.on("crowe:browser:navigate", h); return () => ipcRenderer.removeListener("crowe:browser:navigate", h); },
  // Native menu / tray / global-shortcut actions: new-chat, palette, focus-composer, toggle-theme, pane:term|browser|files.
  onMenuAction: (cb) => { const h = (_e, a) => cb(a); ipcRenderer.on("crowe:menu", h); return () => ipcRenderer.removeListener("crowe:menu", h); },
  // Model catalog (cached in main; drives the router and the Home surface).
  catalog: { get: () => ipcRenderer.invoke("crowe:catalog:get") },
  // Auto-update (packaged builds only; downloads are user-consented).
  update: {
    check: () => ipcRenderer.invoke("crowe:update:check"),
    download: () => ipcRenderer.invoke("crowe:update:download"),
    install: () => ipcRenderer.invoke("crowe:update:install"),
    state: () => ipcRenderer.invoke("crowe:update:state"),
    onChange: (cb) => { const h = (_e, s) => cb(s); ipcRenderer.on("crowe:update", h); return () => ipcRenderer.removeListener("crowe:update", h); },
  },
  // Official plugins (bundled manifest, Phase 1).
  plugins: {
    list: () => ipcRenderer.invoke("crowe:plugins:list"),
    enable: (id, env) => ipcRenderer.invoke("crowe:plugins:enable", { id, env }),
    disable: (id) => ipcRenderer.invoke("crowe:plugins:disable", { id }),
  },
  keys: {
    list: () => ipcRenderer.invoke("crowe:keys:list"),
    set: (provider, key) => ipcRenderer.invoke("crowe:keys:set", { provider, key }),
    remove: (provider) => ipcRenderer.invoke("crowe:keys:remove", { provider }),
    test: (provider) => ipcRenderer.invoke("crowe:keys:test", { provider }),
  },
  operator: {
    status: () => ipcRenderer.invoke("crowe:operator:status"),
    stopAll: () => ipcRenderer.invoke("crowe:operator:stop-all"),
  },
  getConfig: () => ipcRenderer.invoke("crowe:get-config"),
  setConfig: (patch) => ipcRenderer.invoke("crowe:set-config", patch),
});
