#!/usr/bin/env node
// Keeps the mobile port honest against the desktop it was copied from.
//
//   node scripts/test-mobile-bridge.js
//
// mobile/ ships the desktop renderer unmodified and re-implements the bridge
// underneath it. That buys one codebase for the UI and costs three couplings
// that nothing else would notice breaking:
//
//   1. the shape of window.crowe, which preload.js defines and the renderer
//      calls — a method the phone forgot to implement is a TypeError at a tap
//   2. the routing table, copied out of harness.js because the harness is Node
//      and cannot be loaded in a webview — a role added there and not here
//      sends the same question to a different expert on the phone
//   3. the sentences mobile-ui.js rewrites in the renderer's first-run copy,
//      which are matched literally — reword one in renderer.js and the phone
//      silently goes back to offering a terminal it does not have
//
// Everything below is one of those three, plus the www build's own transforms.
// Run under plain node; no Electron, no browser, no network.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

let failures = 0;
// Awaited, so a rejection from an async check fails the run. An earlier draft
// called fn() and moved on: every assertion inside an async check rejected into
// nothing and the suite passed by not looking.
async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    failures += 1;
    console.log(`  FAIL ${name}\n       ${String(e.message || e).split("\n").join("\n       ")}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message); }

// ─── Load both bridges ───────────────────────────────────────────────────────

// preload.js runs in Electron. Feed it a contextBridge that keeps what it is
// handed instead of exposing it to a renderer that does not exist here.
function loadPreloadSurface() {
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api; } },
    ipcRenderer: { invoke: () => Promise.resolve(), send: () => {}, on: () => {}, removeListener: () => {} },
  };
  const require_ = (name) => { if (name === "electron") return electron; throw new Error(`preload required ${name}`); };
  new Function("require", "process", read("preload.js"))(require_, { argv: [] });
  assert(exposed, "preload.js did not expose anything on window.crowe");
  return exposed;
}

// mobile-bridge.js runs in a webview. Give it the smallest globals it touches
// at load: storage it can write to, a fetch that fails the way an offline
// device does, and no Capacitor, which is the browser-preview path.
function loadMobileSurface(fetchImpl, capacitor) {
  const store = new Map();
  const win = {
    Capacitor: capacitor || null,
    crypto: require("crypto").webcrypto,
    CROWE_GROW: require(path.join(root, "grow-schema.js")),
    CroweBillingPortal: require(path.join(root, "renderer/billing-portal.js")),
    open: () => {},
  };
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const consoleLog = [];
  const sandbox = {
    window: win, localStorage,
    // The bridge writes a failed turn's raw error to the console and nowhere a
    // grower reads; recorded here so a check can see it without it printing.
    console: { error: (...a) => consoleLog.push(a.map(String).join(" ")), log: () => {}, warn: () => {} },
    document: { createElement: () => ({ appendChild() {}, style: {}, classList: { add() {} } }) },
    fetch: fetchImpl || (() => Promise.reject(new TypeError("offline"))),
    navigator: { clipboard: { writeText: () => Promise.resolve() }, language: "en-US", languages: ["en-US"] },
    performance: { now: () => 0 },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
  };
  for (const file of ["rooms-web.js", "council.js", "rooms-local.js"])
    new Function("window", "setInterval", read("renderer/" + file))(win, () => 0);
  const src = read("mobile/src/mobile-bridge.js");
  new Function(...Object.keys(sandbox), src)(...Object.values(sandbox));
  assert(win.crowe, "mobile-bridge.js did not install window.crowe");
  // The picker grant lives on window.crowePhone, beside window.crowe rather
  // than on it — the surface parity walk below must see exactly the desktop's
  // shape. Exposed for the phone-file checks without widening the surface.
  loadMobileSurface.lastWindow = win;
  loadMobileSurface.lastConsole = consoleLog;
  return win.crowe;
}

// A gateway that answers in SSE, the way the real one does when it honours
// stream:true. `turns` is one payload list per round; the round with tool_calls
// is what drives the loop round a second time.
function fakeGateway(turns) {
  let round = 0;
  return async (url, init = {}) => {
    if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
    const turn = turns[Math.min(round++, turns.length - 1)];
    const body = turn.map((d) => `data: ${JSON.stringify(d)}\n`).join("") + "data: [DONE]\n";
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

// Every callable path in an exposed surface, one level of grouping deep —
// which is as deep as the bridge goes.
function methodPaths(surface) {
  const out = [];
  for (const [key, value] of Object.entries(surface)) {
    if (typeof value === "function") out.push(key);
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [name, fn] of Object.entries(value)) if (typeof fn === "function") out.push(`${key}.${name}`);
    }
  }
  return out.sort();
}

// Sequential and awaited: the checks read as a transcript of one run, and an
// async assertion that throws lands in the same failure count as a sync one.
(async () => {
  console.log("mobile bridge");
  const desktop = loadPreloadSurface();
  const mobile = loadMobileSurface();

  await check("every desktop bridge method exists on mobile", () => {
    const missing = methodPaths(desktop).filter((p) => {
      const [group, name] = p.split(".");
      const target = name ? mobile[group] && mobile[group][name] : mobile[group];
      return typeof target !== "function";
    });
    assert(!missing.length, `mobile is missing: ${missing.join(", ")}`);
    return `${methodPaths(desktop).length} methods`;
  });

  await check("mobile adds nothing the renderer cannot already call", () => {
    // Extra methods are not a failure in themselves, but an accidental one is a
    // method the desktop will never grow — so they are declared here by name.
    //
    // remote.* is deliberate and phone-only. The desktop owns its workspace
    // directly: main.js forks a pty, walks a real file tree, shells out to git.
    // A phone cannot, so it drives a machine that can, over Tailscale. There is
    // nothing for the desktop to grow here — it is already standing where these
    // calls are trying to reach.
    //
    // mobile.openExternal is the same shape of deliberate. The desktop opens a
    // page by embedding one: the browser panel mounts an Electron <webview> and
    // drives it. That element does not exist in a WKWebView, so the phone hands
    // the address to the system browser instead. There is nothing for the
    // desktop to grow here either — it already has the engine this is standing
    // in for.
    const ALLOWED_EXTRA = ["remote.status", "remote.pair", "remote.run", "remote.activity", "mobile.openExternal", "auth.deleteAccount",
      "intents.take", "reminders.list", "reminders.add", "reminders.pending", "reminders.remove", "camera.list", "camera.add", "diag.list", "diag.clear", "diag.note", "gates.list", "gates.decide",
      // The Crowe cloud computer is the phone's other machine: paired with the Crowe ID, not a scanned code.
      "remote.pairCloud", "remote.unpairCloud"];
    const extra = methodPaths(mobile).filter((p) => !methodPaths(desktop).includes(p) && !ALLOWED_EXTRA.includes(p));
    assert(!extra.length, `undeclared mobile-only methods: ${extra.join(", ")}`);
  });

  await check("every call answers with a promise, every subscription with a function", () => {
    const wrong = [];
    for (const p of methodPaths(mobile)) {
      const [group, name] = p.split(".");
      const fn = name ? mobile[group][name] : mobile[group];
      const subscription = /(^|\.)on[A-Z]/.test(p);
      let result;
      try { result = fn(subscription ? () => {} : undefined); } catch (e) { wrong.push(`${p} threw ${e.message}`); continue; }
      if (subscription) {
        // ipcRenderer.on returns its remover synchronously; a promise here would
        // leave the renderer holding a thenable it tries to call at teardown.
        if (typeof result !== "function") wrong.push(`${p} did not return an unsubscribe function`);
      } else if (!result || typeof result.then !== "function") {
        wrong.push(`${p} did not return a promise`);
      }
    }
    assert(!wrong.length, wrong.join("\n"));
    return `${methodPaths(mobile).length} methods`;
  });

  await check("refused capabilities say why instead of failing empty", async () => {
    const cases = [["git.status", await mobile.git.status()], ["pty.start", await mobile.pty.start({})],
                   ["fs.read", await mobile.fs.read("x")], ["plugins.enable", await mobile.plugins.enable("x")]];
    for (const [name, result] of cases) {
      assert(result && typeof result.error === "string" && result.error.length > 20,
        `${name} answered ${JSON.stringify(result)} — a refusal has to explain itself`);
    }
  });

  await check("the update banner stays hidden", async () => {
    // renderer.js hides it for idle/current/dev and draws an empty bar for
    // anything else, so the status the phone reports has to be one of those.
    const state = await mobile.update.state();
    assert(["idle", "current", "dev"].includes(state.status), `update.state() reported "${state.status}"`);
  });

  await check("keys.list returns { encrypted, providers }", async () => {
    const result = await mobile.keys.list();
    assert(Array.isArray(result.providers) && result.providers.length, "no providers array — the Key Manager renders empty");
    assert(typeof result.encrypted === "boolean", "encrypted flag missing");
    assert(read("renderer/renderer.js").includes("result.encrypted?"), "renderKeyManager no longer reads result.encrypted");
  });

  // ─── The agent loop ──────────────────────────────────────────────────────────
  /* The one path with no desktop twin to compare against: main.js delegates to
     harness.runAgent, and the phone runs its own smaller loop. What has to hold
     is the event stream, because the transcript, the HUD, the agent panels and
     the workflow runner all read it — and every one of them reads a different
     part, so a missing event type is a surface that goes quiet rather than an
     error anyone sees. */

  console.log("agent loop");
  await check("an explicit engine survives tool rounds, session changes, and reload with request evidence", async () => {
    const bodies = [], events = [];
    let release, entered; const ready = new Promise(r => entered = r);
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status:200 });
      const body = JSON.parse(init.body); bodies.push(body);
      if (bodies.length === 1) { entered(); await new Promise(r => release = r); }
      const data = bodies.length === 1 ? { model:"gpt-6-astra", content:"", tool_calls:[{ id:"clock", type:"function", function:{ name:"fixture_read", arguments:"{}" } }] }
        : { model:"gpt-6-astra", content:"The fixture says noon." };
      return new Response(JSON.stringify(data), { status:200, headers:{"content-type":"application/json"} });
    });
    loadMobileSurface.lastWindow.croweConnectors = {
      tools: async () => [{type:"function",function:{name:"fixture_read",parameters:{type:"object",properties:{}}}}],
      owns: n => n === "fixture_read", act: async () => "noon"
    };
    await bridge.setConfig({ token:"header."+Buffer.from('{"email":"grower@example.com","tier":"pro","exp":9999999999}').toString("base64")+".sig" });
    const a = await bridge.sessions.new();
    await bridge.sessions.update(a.id, { model:"gpt-6-astra", name:"First", brief:"Be precise." });
    bridge.agent.onEvent(e => events.push(e));
    const run = bridge.agent.run([{role:"user",content:"Inspect the cultivation fixture."}], "main", {model:"gpt-6-astra",sessionId:a.id,requestId:"request-a"});
    await ready;
    const b = await bridge.sessions.new(); await bridge.sessions.update(b.id, {model:"glm-5.3",name:"Second"});
    release(); const result = await run;
    assert(result.done && bodies.length === 2, "tool round did not complete");
    assert(bodies.every(b => b.model === "gpt-6-astra"), "specialist routing changed the selected engine");
    assert(bodies[1].messages.some(m => m.role === "tool" && m.tool_call_id === "clock" && m.content === "noon"), "tool result did not reach the chosen engine");
    assert(events.every(e => e.requestId === "request-a" && e.sessionId === a.id), "event lost its request identity");
    const first = await bridge.sessions.load(a.id), second = await bridge.sessions.load(b.id);
    assert(first.model === "gpt-6-astra" && first.name === "First" && first.brief === "Be precise.", "session choice or metadata was lost");
    assert(first.messages.at(-1).engine.responses.at(-1).reportedModel === "gpt-6-astra", "responder evidence was not saved");
    assert(second.model === "glm-5.3" && second.messages.length === 0, "late completion overwrote another conversation");
    delete loadMobileSurface.lastWindow.croweConnectors;
  });
  await check("explicit plan rejection and unavailable engines never fall back; missing responder stays unknown", async () => {
    for (const status of [403,404,503,200]) {
      const asked = [];
      const bridge = loadMobileSurface(async (url, init = {}) => {
        if (!String(url).includes("/api/gateway/chat")) return new Response("{}",{status:200});
        asked.push(JSON.parse(init.body).model);
        return new Response(JSON.stringify(status === 200 ? {content:"hello"} : {detail:status === 403 ? "Model 'gpt-6-astra' requires pro plan or higher" : "unavailable"}),{status,headers:{"content-type":"application/json"}});
      });
      await bridge.setConfig({token:"header."+Buffer.from('{"email":"grower@example.com","exp":9999999999}').toString("base64")+".sig"});
      const out = await bridge.agent.run([{role:"user",content:"hello"}],"main",{model:"gpt-6-astra",requestId:"test"});
      assert(asked.length === 1 && asked[0] === "gpt-6-astra", `${status}: engine was substituted`);
      assert(out.done === (status === 200), `${status}: wrong outcome`);
      if (status === 200) assert(out.engine.responses[0].reportedModel === "", "request was fabricated into responder evidence");
    }
  });

  await check("Stop during the initial save prevents the selected engine from starting", async () => {
    const prefs = new Map(); let release, entered, calls = 0;
    const began = new Promise(r => { entered = r; });
    const held = new Promise(r => { release = r; });
    const bridge = loadMobileSurface(async url => {
      if (String(url).includes("/api/gateway/chat")) calls++;
      return new Response("{}",{status:200});
    },{Plugins:{Preferences:{
      get:async ({key}) => ({value:prefs.get(key)||null}),
      set:async ({key,value}) => { if (key.startsWith("session:") && !prefs.has(key)) { entered(); await held; } prefs.set(key,value); },
      remove:async ({key}) => {prefs.delete(key);}
    }}});
    await bridge.setConfig({token:"a.b.c"});
    const pending = bridge.agent.run([{role:"user",content:"hello"}],"main",{model:"gpt-6-astra"});
    await began; bridge.agent.stop(); release();
    const out = await pending;
    assert(out.stopped && !out.done && calls === 0, "Stop during preparation still started a request");
    const next = await bridge.agent.run([{role:"user",content:"next"}],"main",{model:"gpt-6-astra"});
    assert(calls === 1 && !next.stopped, "cancelled preparation stranded the run lock");
  });
  await check("an empty photo reply preserves both responder receipts on disk", async () => {
    const bridge = loadMobileSurface(async url => new Response(JSON.stringify(String(url).includes("/api/gateway/chat") ? {model:"gpt-6-astra",content:""} : {}),{headers:{"content-type":"application/json"}}));
    await bridge.setConfig({token:"header."+Buffer.from('{"email":"fixture@example.com","tier":"pro","exp":9999999999}').toString("base64")+".sig"});
    loadMobileSurface.lastWindow.crowePhone.addImage("block.jpg","data:image/jpeg;base64,/9j/AAAA");
    const session = await bridge.sessions.new();
    const out = await bridge.agent.run([{role:"user",content:"Describe this photo"}],"main",{model:"gpt-6-astra",sessionId:session.id});
    const saved = await bridge.sessions.load(session.id);
    assert(!out.done && out.engine.responses.length === 2, "empty photo discarded collected evidence");
    assert(saved.messages.at(-1).engine.responses.length === 2, "photo evidence was not durable");
  });

  await check("a plan-gate 403 falls to the free model once, with a plain notice and no error", async () => {
    const asked = [];
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      const model = JSON.parse(init.body || "{}").model;
      asked.push(model);
      if (model !== "crowelm-flash") {
        return new Response(JSON.stringify({ detail: `Model '${model}' requires personal plan or higher` }),
          { status: 403, headers: { "content-type": "application/json" } });
      }
      const body = [{ delta: { content: "Free tier answer." } }, { usage: { prompt_tokens: 20, completion_tokens: 4 } }]
        .map((d) => `data: ${JSON.stringify(d)}\n`).join("") + "data: [DONE]\n";
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    // Signed in with a tier the mirror accepts, so the 403 path is what gets exercised.
    await bridge.setConfig({ model: "crowelm", token: "header." + Buffer.from('{"email":"grower@example.com","crowe_tier":"pro","exp":9999999999}').toString("base64") + ".sig" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "what time is it" }]);
    off();
    assert(asked.join(",") === "crowelm,crowelm-flash", `asked the gateway for: ${asked.join(", ")}`);
    const types = seen.map((e) => e.type);
    assert(types.includes("plan"), `no plan notice — the stream was: ${types.join(", ")}`);
    assert(!types.includes("error"), "the plan gate surfaced as an error instead of a fallback");
    const plan = seen.find((e) => e.type === "plan");
    assert(/personal plan or higher/.test(plan.text) && !/—/.test(plan.text), "plan notice wording");
    assert(result && /Free tier answer/.test(result.text || ""), "the free model's answer did not land");
  });
  await check("a token with no tier claim routes to the free model before the first call", async () => {
    const asked = [];
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (String(url).includes("/api/gateway/catalog")) {
        return new Response(JSON.stringify({ models: [
          { model: "crowelm", name: "CroweLM", min_plan: "personal" },
          { model: "crowelm-mycelium", name: "CroweLM Mycelium", min_plan: "free-anonymous" },
        ] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      asked.push(JSON.parse(init.body || "{}").model);
      const body = [{ delta: { content: "ok" } }].map((d) => `data: ${JSON.stringify(d)}\n`).join("") + "data: [DONE]\n";
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    await bridge.setConfig({ model: "crowelm", token: "header." + Buffer.from('{"email":"grower@example.com","exp":9999999999}').toString("base64") + ".sig" });
    // catalog.get fires the fetch without awaiting it (the panel renders from
    // cache); give the scripted response a tick to land in the cache.
    await bridge.catalog.get();
    await new Promise((r) => setTimeout(r, 50));
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    await bridge.agent.run([{ role: "user", content: "what time is it" }]);
    off();
    assert(asked.join(",") === "crowelm-mycelium", `asked the gateway for: ${asked.join(", ")}`);
    assert(seen.some((e) => e.type === "plan"), "no plan notice ahead of the route");
  });
  await check("connector tools ride along to the gateway and their calls are answered through it", async () => {
    // connectors.js exposes window.croweConnectors; the bridge widens the tool list
    // it sends and routes those calls back to the gateway, which holds the grant.
    const bodies = [];
    const gw = fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "google_calendar_list_events", arguments: '{"query":"harvest"}' } }] } },
       { usage: { prompt_tokens: 50, completion_tokens: 10 } }],
      [{ delta: { content: "One event: Harvest at 9." } }, { usage: { prompt_tokens: 90, completion_tokens: 8 } }],
    ]);
    const bridge = loadMobileSurface(async (url, init = {}) => { if (String(url).includes("/api/gateway/chat")) bodies.push(JSON.parse(init.body)); return gw(url, init); });
    const win = loadMobileSurface.lastWindow;
    const acted = [];
    win.croweConnectors = {
      tools: async () => [{ type: "function", function: { name: "google_calendar_list_events", description: "list", parameters: { type: "object", properties: {} } } }],
      owns: (n) => n === "google_calendar_list_events",
      act: async (n, a) => { acted.push([n, a]); return JSON.stringify({ events: [{ summary: "Harvest" }], count: 1 }); },
    };
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","exp":9999999999}').toString("base64") + ".sig" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "what is on my calendar about the harvest" }]);
    off();
    assert(result.done && /Harvest at 9/.test(result.text), `turn returned ${JSON.stringify(result)}`);
    const names = (bodies[0].tools || []).map((t) => t.function.name);
    assert(names.includes("google_calendar_list_events") && !names.includes("read_grow") && !names.includes("log_grow"), `tools sent: ${names.join(",")}`);
    assert(acted.length === 1 && acted[0][0] === "google_calendar_list_events" && acted[0][1].query === "harvest", `act saw ${JSON.stringify(acted)}`);
    const toolMsg = bodies[1].messages.find((m) => m.role === "tool");
    assert(toolMsg && /Harvest/.test(toolMsg.content), "the connector result did not go back to the model");
    const tr = seen.find((e) => e.type === "tool_result");
    assert(tr && tr.status === "ok", "no tool_result event for the connector call");
    delete win.croweConnectors;
    return "tools merged, call answered via the gateway, result fed back";
  });
  await check("the vault falls back to Preferences when the Keychain refuses, instead of signing the person out", async () => {
    // vault.js sits in front of the bridge's store for the "config" record. A
    // rejected Keychain read must answer from Preferences and leave the key
    // unmigrated; a rejected write must land in Preferences.
    const load = (vaultStub) => {
      const prefs = new Map([["config", JSON.stringify({ token: "t.o.k", refreshToken: "r" })]]);
      const Preferences = { get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }), set: async ({ key, value }) => { prefs.set(key, value); }, remove: async ({ key }) => { prefs.delete(key); } };
      const win = { Capacitor: { isNativePlatform: () => true, Plugins: { CroweVault: vaultStub, Preferences } } };
      new Function("window", read("mobile/src/vault.js"))(win);
      assert(win.croweVault && win.croweVault.handles("config") && !win.croweVault.handles("grow"), "vault.js did not install croweVault for config only");
      return { vault: win.croweVault, prefs };
    };
    // 1. Keychain refuses every read: Preferences answers, and keeps the record.
    let calls = [];
    let { vault, prefs } = load({ get: async () => { calls.push("get"); throw new Error("keychain read failed: -25300"); }, set: async () => { calls.push("set"); }, remove: async () => {} });
    const v = await vault.get("config");
    assert(v && JSON.parse(v).token === "t.o.k", `a refused Keychain read did not fall back to Preferences: ${v}`);
    assert(prefs.has("config"), "the fallback read removed the record from Preferences");
    // 2. Keychain refuses the write: Preferences takes it.
    ({ vault, prefs } = load({ get: async () => ({ value: null }), set: async () => { throw new Error("keychain write failed: -34018"); }, remove: async () => {} }));
    await vault.set("config", JSON.stringify({ token: "new" }));
    assert(JSON.parse(prefs.get("config")).token === "new", "a refused Keychain write was lost");
    let strictRefused = false;
    try { await vault.set("config", JSON.stringify({ token: "", refreshToken: "" }), { strict: true }); }
    catch { strictRefused = true; }
    assert(strictRefused, "sign-out silently accepted a Preferences-only write while the Keychain refused");
    // 3. Healthy Keychain: the first read migrates Preferences into it and clears Preferences.
    const kc = new Map();
    ({ vault, prefs } = load({ get: async ({ key }) => ({ value: kc.has(key) ? kc.get(key) : null }), set: async ({ key, value }) => { kc.set(key, value); }, remove: async ({ key }) => { kc.delete(key); } }));
    const m = await vault.get("config");
    assert(m && JSON.parse(m).token === "t.o.k" && kc.has("config") && !prefs.has("config"), "a healthy Keychain did not take over the record on first read");
    prefs.set("config", JSON.stringify({ token: "stale-fallback" }));
    await vault.set("config", JSON.stringify({ token: "", refreshToken: "" }), { strict: true });
    assert(!JSON.parse(kc.get("config")).token && !prefs.has("config"), "sign-out retained a credential in a backing store");
    return "refused read -> Preferences (kept); refused write -> Preferences; healthy -> migrated once";
  });

  await check("the share inbox reads the App Group natively and never switches the Preferences group", async () => {
    // The Capacitor Preferences plugin never opens a UserDefaults suite: its
    // "group" is a key prefix on the standard defaults, and configure() swaps
    // one shared instance. So the extension's note is read in Swift, and the
    // two sides must agree on the suite and the key.
    const inbox = read("mobile/src/share-inbox.js");
    const vaultSwift = read("mobile/ios/App/App/CroweVault.swift");
    const shareSwift = read("mobile/ios/App/CroweShare/ShareViewController.swift");
    assert(/Vault\.takeShared\(\)/.test(inbox), "share-inbox.js must read the note through CroweVault.takeShared");
    assert(!/Preferences\.configure/.test(inbox), "share-inbox.js must never call Preferences.configure");
    assert(/name: "takeShared"/.test(vaultSwift) && /UserDefaults\(suiteName: shareGroup\)/.test(vaultSwift), "CroweVault.swift must declare takeShared over the App Group suite");
    const group = /shareGroup = "([^"]+)"/.exec(vaultSwift), key = /shareKey = "([^"]+)"/.exec(vaultSwift);
    assert(group && shareSwift.includes(`"${group[1]}"`), "the extension and the vault name different App Groups");
    assert(key && shareSwift.includes(`"${key[1]}"`), "the extension and the vault name different keys");
    assert(/removeObject\(forKey: shareKey\)/.test(vaultSwift), "takeShared must remove the note as it reads it");
    return `${group[1]} / ${key[1]}, read natively, removed on read`;
  });

  await check("the speaker reads the Reply voice setting, keeps the phone's voice off the network, and notes what spoke", async () => {
    // speak.js and the Settings row share one key in localStorage; nothing in
    // the bridge carries the preference, so the contract is held here in text.
    const speak = read("mobile/src/speak.js"), ui = read("mobile/src/mobile-ui.js");
    assert(/localStorage\.getItem\("crowe-reply-voice"\)/.test(speak), "speak.js must read crowe-reply-voice");
    assert(/localStorage\.setItem\("crowe-reply-voice"/.test(ui), "the Settings row must write crowe-reply-voice");
    assert(/\["neural", "phone"\]/.test(speak) && /VOICES = \["neural", "phone"\]/.test(ui), "the two sides must agree on the two voices");
    assert(/id !== "michael"/.test(speak) && !/value="michael"/.test(ui), "the retired cloned voice must never be offered or requested");
    assert(/preferred === "phone" \|\| !window\.croweCloud/.test(speak), "the phone's own voice must use the local fallback");
    assert(/x-crowe-voice/.test(speak) && /x-crowe-chars/.test(speak) && /diag\?\.note\("speech"/.test(speak), "each gateway read must note the voice that spoke and the characters it cost");
    return "one localStorage key, three voices, phone stays local, speech noted in Diagnostics";
  });

  await check("a streamed turn with a tool call emits the events the UI reads", async () => {
    const bridge = loadMobileSurface(fakeGateway([
      // Round one: a little prose, then a call to write the flush down.
      [{ delta: { content: "Logging that flush. " } },
       { delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "log_grow", arguments: '{"type":"flushes","record":{"block":"260722-01","n":1,"date":"2026-07-30","weight":"4.2","grade":"A"}}' } }] } },
       { usage: { prompt_tokens: 120, completion_tokens: 40 } }],
      // Round two: the answer, no more tools.
      [{ delta: { content: "Logged. That is 4.2 lb off 260722-01." } },
       { usage: { prompt_tokens: 260, completion_tokens: 22 } }],
    ]));
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","exp":9999999999}').toString("base64") + ".sig" });

    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "Log 4.2 lb off 260722-01, flush 1, grade A, today." }]);
    off();

    const types = seen.map((e) => e.type);
    for (const want of ["route", "assistant_delta", "assistant", "tool_call", "tool_result", "telemetry", "final"]) {
      assert(types.includes(want), `no ${want} event — the stream was: ${types.join(", ")}`);
    }
    assert(seen.every((e) => e.agentId === "main"), "an event went out without an agentId; every surface filters on it");
    assert(result.done && /4\.2 lb/.test(result.text), `the turn returned ${JSON.stringify(result)}`);

    const call = seen.find((e) => e.type === "tool_call");
    assert(call.name === "log_grow" && call.args.type === "flushes", `tool_call carried ${JSON.stringify(call)}`);
    const rows = await bridge.grow.list("flushes");
    assert(rows.length === 1 && rows[0].weight === "4.2", `the tool did not write the record: ${JSON.stringify(rows)}`);
    const sessions = await bridge.sessions.list();
    assert(sessions.length === 1, "the turn was not persisted to a session");

    const telemetry = seen.filter((e) => e.type === "telemetry").pop();
    assert(telemetry.promptTokens === 380 && telemetry.completionTokens === 62,
      `the meter did not accumulate across rounds: ${JSON.stringify(telemetry)}`);
    return `${types.length} events over 2 rounds`;
  });

  await check("the cultivation pin routes to the grower, not the router's guess", async () => {
    const bridge = loadMobileSurface(fakeGateway([[{ delta: { content: "ok" } }]]));
    await bridge.setConfig({ token: "a.b.c" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    await bridge.agent.run([{ role: "user", content: "how is the weather" }], "main", { role: "cultivation" });
    off();
    const route = seen.find((e) => e.type === "route");
    assert(route.model === "crowelm-grower", `pinned cultivation routed to ${route.model}`);
    assert(/pinned/.test(route.reason), `the route did not report the pin: ${route.reason}`);
  });

  await check("a read-only tier is not handed a tool that writes", async () => {
    const bridge = loadMobileSurface(fakeGateway([[{ delta: { content: "ok" } }]]));
    await bridge.setConfig({ token: "a.b.c", autonomy: "readonly" });
    await bridge.agent.run([{ role: "user", content: "log something" }]);
    assert(!(await bridge.grow.list("log")).length, "a read-only turn still wrote a record");

    // The tier decides which tools are advertised, but a model that calls one
    // anyway — out of an older turn, or its own invention — has to be refused
    // at the tool rather than trusted to have read the list.
    const bridge2 = loadMobileSurface(fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "log_grow", arguments: '{"type":"log","record":{"date":"2026-07-30","subject":"x","entry":"y"}}' } }] } }],
      [{ delta: { content: "understood" } }],
    ]));
    await bridge2.setConfig({ token: "a.b.c", autonomy: "readonly" });
    const events = [];
    const off2 = await bridge2.agent.onEvent((ev) => events.push(ev));
    await bridge2.agent.run([{ role: "user", content: "log something" }]);
    off2();
    const refusal = events.find((e) => e.type === "tool_result");
    assert(refusal && refusal.status === "blocked", `log_grow was not blocked: ${JSON.stringify(refusal)}`);
    assert(!(await bridge2.grow.list("log")).length, "the blocked call wrote the record anyway");
  });

  await check("a file handed to the phone answers at its phone: path, unpaired", async () => {
    // The picker grant: mobile-ui.js registers what the user chose, and the
    // file tools answer phone: paths from the store with no machine paired —
    // pairing is about reaching another computer, and this file never left
    // this one. The tier still gates: readonly may read, not write.
    const bridge = loadMobileSurface(fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"phone:notes.md"}' } }] } }],
      [{ delta: { content: "The note says water block 12." } }],
    ]));
    const win = loadMobileSurface.lastWindow;
    assert(win.crowePhone, "mobile-bridge.js did not install window.crowePhone");
    win.crowePhone.add("notes.md", "water block 12 tomorrow");
    await bridge.setConfig({ token: "a.b.c", autonomy: "readonly" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "read my note" }]);
    off();
    const tr = seen.find((e) => e.type === "tool_result");
    assert(tr && /water block 12/.test(String(tr.result)), `read_file phone: answered ${JSON.stringify(tr)}`);
    assert(result.done, "the turn did not finish");
  });

  await check("a photo rides inside the turn as an image part and goes to Crowe Vision", async () => {
    // The camera grant: mobile-ui.js downsizes the picture and hands it over
    // as a data URL; the bridge puts it on the user's message as an image_url
    // part, routes that turn to crowelm-vision, announces it, and clears it.
    const asked = [], bodies = [];
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      const body = JSON.parse(init.body || "{}"); asked.push(body.model); bodies.push(body);
      return new Response(`data: ${JSON.stringify({ delta: { content: "Green Trichoderma, lower left corner. Isolate it." } })}\ndata: [DONE]\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const win = loadMobileSurface.lastWindow;
    assert(win.crowePhone.addImage("block.txt", "not an image").error, "a non-image was accepted as a photo");
    const r = win.crowePhone.addImage("block.jpg", "data:image/jpeg;base64,/9j/AAAA");
    assert(r.ok && win.crowePhone.images().length === 1, `the photo was not held: ${JSON.stringify(r)}`);
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","tier":"pro","exp":9999999999}').toString("base64") + ".sig" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "Is this contamination?" }]);
    off();
    assert(asked.join(",") === "crowelm-vision", `asked the gateway for: ${asked.join(", ")}`);
    const last = bodies[0].messages.filter((m) => m.role === "user").pop();
    assert(Array.isArray(last.content) && last.content[0].type === "text" && last.content[0].text === "Is this contamination?"
      && last.content[1].type === "image_url" && /^data:image\/jpeg;base64,/.test(last.content[1].image_url.url),
      `the user turn was ${JSON.stringify(last.content).slice(0, 200)}`);
    assert(/Follow the user's question, not an assumed industry or task/.test(bodies[0].messages[0].content), "the system prompt did not carry the vision brief");
    const route = seen.find((e) => e.type === "route");
    assert(route && route.expert === "vision" && route.model === "crowelm-vision", `route was ${JSON.stringify(route)}`);
    const photos = seen.find((e) => e.type === "photos");
    assert(photos && photos.names[0] === "block.jpg" && photos.thumbs[0].startsWith("data:image/jpeg"), "no photos event for the transcript thumbnail");
    assert(win.crowePhone.images().length === 0, "the photo was not cleared after the turn");
    assert(result.done && /Trichoderma/.test(result.text), `the turn returned ${JSON.stringify(result)}`);
    return "image part sent, vision routed, photo cleared";
  });

  await check("the REGIONS line a vision reply opens with becomes its own event and never reaches the transcript", async () => {
    // The brief asks the model to open with one line naming the areas it examined.
    // Split across chunks the way a stream lands, that line must arrive as
    // vision_regions with parsed fractions, and neither the deltas nor the final
    // text may carry a character of it.
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      const chunks = ['REGIONS: [{"label": "green patch, lower left", "x": 0.05, "y": 0.6', ', "w": 0.3, "h": 0.3}, {"label": "healthy mycelium", "x": 0.4, "y": 0.1, "w": 0.5, "h": 0.4}]\n', "\nGreen Trichoderma in the lower left. ", "Isolate the block today."];
      return new Response(chunks.map((c) => `data: ${JSON.stringify({ delta: { content: c } })}\n`).join("") + "data: [DONE]\n",
        { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const win = loadMobileSurface.lastWindow;
    win.crowePhone.addImage("block.jpg", "data:image/jpeg;base64,/9j/AAAA");
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","tier":"pro","exp":9999999999}').toString("base64") + ".sig" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "Is this contamination?" }]);
    off();
    const regions = seen.find((e) => e.type === "vision_regions");
    assert(regions && regions.regions.length === 2 && regions.regions[0].label === "green patch, lower left" && regions.regions[0].x === 0.05 && regions.regions[1].w === 0.5,
      `vision_regions was ${JSON.stringify(regions)}`);
    const deltas = seen.filter((e) => e.type === "assistant_delta").map((e) => e.text).join("");
    assert(!/REGIONS/.test(deltas) && /^Green Trichoderma/.test(deltas), `deltas carried: ${JSON.stringify(deltas).slice(0, 120)}`);
    const final = seen.find((e) => e.type === "assistant");
    assert(final && /^Green Trichoderma/.test(final.text) && !/REGIONS/.test(final.text), `final text was ${JSON.stringify(final && final.text).slice(0, 120)}`);
    assert(seen.findIndex((e) => e.type === "vision_regions") < seen.findIndex((e) => e.type === "assistant_delta"), "the regions arrived after the prose started");
    assert(result.done && /^Green Trichoderma/.test(result.text), `the turn returned ${JSON.stringify(result).slice(0, 120)}`);
    return "2 regions lifted before the first delta; transcript clean";
  });

  await check("the owner account is asked for a REASONING line and gets it as its own event; a customer is asked for neither", async () => {
    const mk = (email) => {
      const bodies = [];
      const bridge = loadMobileSurface(async (url, init = {}) => {
        if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
        bodies.push(JSON.parse(init.body || "{}"));
        const frames = ['REGIONS: [{"label":"Substrate face","x":0.1,"y":0.2,"w":0.5,"h":0.5}]\n', 'NOTES: The face is uniformly white with no ', 'green, so contamination is ruled out; the caps are still curled, so it is not past peak.\n\n', 'Healthy. Harvest today.'];
        return new Response(frames.map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n`).join("") + "data: [DONE]\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      });
      return { bridge, bodies, win: loadMobileSurface.lastWindow, tok: "header." + Buffer.from(JSON.stringify({ email, tier: "enterprise", exp: 9999999999 })).toString("base64") + ".sig" };
    };
    // owner
    let { bridge, bodies, win, tok } = mk("michael@crowelogic.com");
    win.crowePhone.addImage("block.jpg", "data:image/jpeg;base64,/9j/AAAA");
    await bridge.setConfig({ token: tok });
    let seen = []; let off = await bridge.agent.onEvent((ev) => seen.push(ev));
    let result = await bridge.agent.run([{ role: "user", content: "Look at this." }]); off();
    assert(/NOTES:/.test(bodies[0].messages[0].content) && !/REASONING:/.test(bodies[0].messages[0].content), "the owner's system prompt must ask for NOTES, never REASONING (the model answers empty to that word)");
    const reason = seen.find((e) => e.type === "vision_reasoning");
    assert(reason && /ruled out/.test(reason.text) && /not past peak/.test(reason.text), `no reasoning event for the owner: ${JSON.stringify(reason)}`);
    let deltas = seen.filter((e) => e.type === "assistant_delta").map((e) => e.text).join("");
    assert(!/NOTES|REASONING|REGIONS/.test(deltas) && deltas === "Healthy. Harvest today.", `owner transcript carried: ${JSON.stringify(deltas)}`);
    assert(result.text === "Healthy. Harvest today.", `owner final text: ${JSON.stringify(result.text)}`);
    // customer
    ({ bridge, bodies, win, tok } = mk("grower@example.com"));
    win.crowePhone.addImage("block.jpg", "data:image/jpeg;base64,/9j/AAAA");
    await bridge.setConfig({ token: tok });
    seen = []; off = await bridge.agent.onEvent((ev) => seen.push(ev));
    result = await bridge.agent.run([{ role: "user", content: "Look at this." }]); off();
    assert(!/NOTES:|REASONING:/.test(bodies[0].messages[0].content), "a customer's system prompt asked for notes or reasoning");
    assert(!seen.some((e) => e.type === "vision_reasoning"), "a customer received a reasoning event");
    deltas = seen.filter((e) => e.type === "assistant_delta").map((e) => e.text).join("");
    assert(!/REASONING|REGIONS/.test(deltas), `customer transcript carried: ${JSON.stringify(deltas)}`);
    return "owner: asked, lifted, shown; customer: not asked, nothing shown, transcript clean either way";
  });

  await check("an empty vision completion is asked once more, then reported as such, not as a blank answer", async () => {
    let asks = 0;
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      asks += 1;
      return new Response('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4437,"completion_tokens":0}}\ndata: [DONE]\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const win = loadMobileSurface.lastWindow;
    win.crowePhone.addImage("block.jpg", "data:image/jpeg;base64,/9j/AAAA");
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","tier":"pro","exp":9999999999}').toString("base64") + ".sig" });
    const seen = []; const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "Look at this." }]); off();
    const err = seen.find((e) => e.type === "error");
    assert(err && /returned nothing for this photo/.test(err.text), `no plain error for the empty completion: ${JSON.stringify(seen.map((e) => e.type))}`);
    assert(result.done === false, "an empty vision answer was treated as done");
    assert(asks === 2, `expected one retry (2 asks), got ${asks}`);
    return "0-token vision reply: asked twice, then a sentence the grower can act on";
  });

  await check("a vision reply with no REGIONS line streams untouched", async () => {
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      return new Response(["Regular ", "answer, no map."].map((c) => `data: ${JSON.stringify({ delta: { content: c } })}\n`).join("") + "data: [DONE]\n",
        { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const win = loadMobileSurface.lastWindow;
    win.crowePhone.addImage("block.jpg", "data:image/jpeg;base64,/9j/AAAA");
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","tier":"pro","exp":9999999999}').toString("base64") + ".sig" });
    const seen = []; const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "What is this?" }]); off();
    assert(!seen.some((e) => e.type === "vision_regions"), "regions were invented");
    assert(seen.filter((e) => e.type === "assistant_delta").map((e) => e.text).join("") === "Regular answer, no map.", "the prose was altered");
    assert(result.text === "Regular answer, no map.", `final was ${JSON.stringify(result.text)}`);
    return "no line, nothing held back";
  });

  await check("a free account is told Crowe Vision needs a plan, and no text model is asked to see", async () => {
    const asked = [];
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (String(url).includes("/api/gateway/catalog")) {
        return new Response(JSON.stringify({ models: [
          { model: "crowelm-flash", name: "CroweLM Flash", min_plan: "free" },
          { model: "crowelm-vision", name: "CroweLM Vision", min_plan: "personal" },
        ] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      asked.push(JSON.parse(init.body || "{}").model);
      return new Response("data: [DONE]\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const win = loadMobileSurface.lastWindow;
    win.crowePhone.addImage("plate.jpg", "data:image/jpeg;base64,/9j/AAAA");
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","exp":9999999999}').toString("base64") + ".sig" });
    await bridge.catalog.get();
    await new Promise((r) => setTimeout(r, 50));
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "what is this" }]);
    off();
    assert(asked.length === 0, `the gateway was asked anyway: ${asked.join(", ")}`);
    const err = seen.find((e) => e.type === "error");
    assert(err && /Crowe Vision reads photos on the personal plan/.test(err.text), `the refusal was ${JSON.stringify(err)}`);
    assert(!result.done && win.crowePhone.images().length === 0, "the photo should be cleared and the turn not done");
    return "refused in words, nothing sent";
  });

  await check("the iOS native fallback permits a slow reply and reads a stream without requesting one", async () => {
    // Since control plane 0.2.17 the gateway honours stream:true. CapacitorHttp
    // hands back one finished body, so a fallback that forwards the fetch body
    // unchanged gets an event stream, fails to parse it as JSON, and shows the
    // user an empty answer ("Done. See the workspace."). This was every phone
    // reply on 2026-09-09 until it was fixed.
    const prefs = new Map();
    const seen = [];
    const capacitor = { getPlatform: () => "ios", Plugins: {
      Preferences: {
        get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
        set: async ({ key, value }) => { prefs.set(key, value); },
        remove: async ({ key }) => { prefs.delete(key); },
      },
      CapacitorHttp: { request: async (opts) => {
        seen.push(opts);
        // Mirror URLRequest's timeout selection in the installed iOS plugin.
        // A six-second model reply used to fail despite readTimeout=650000.
        if (String(opts.url).includes("/api/gateway/chat") && (opts.connectTimeout ?? opts.readTimeout ?? 600000) < 6000) {
          throw new Error("The request timed out.");
        }
        return { status: 200, data:
        'data: {"choices":[{"delta":{"content":"Whole "}}]}\ndata: {"choices":[{"delta":{"content":"answer."}}]}\ndata: {"usage":{"prompt_tokens":5,"completion_tokens":2}}\ndata: [DONE]\n' }; } },
    } };
    const bridge = loadMobileSurface(() => Promise.reject(new TypeError("Failed to fetch")), capacitor);
    await bridge.setConfig({ token: "a.b.c" });
    const result = await bridge.agent.run([{ role: "user", content: "hi" }]);
    const chat = seen.find((o) => String(o.url).includes("/api/gateway/chat"));
    assert(chat, "the fallback never reached the gateway");
    assert(chat.data && chat.data.stream === undefined, `the native body still asked to stream: ${JSON.stringify(chat.data.stream)}`);
    assert(result.done && result.text === "Whole answer.", `the fallback returned ${JSON.stringify(result)}`);
    return "six-second reply survives the iOS request budget; native SSE body is read";
  });

  await check("a truncated stream keeps its partial answer and engine receipt but fails the turn", async () => {
    const bridge = loadMobileSurface(async (url) => String(url).includes("/api/gateway/chat")
      ? new Response('data: {"model":"kimi-k3","choices":[{"delta":{"content":"Partial answer"}}]}\n', { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response("{}", { status: 200 }));
    await bridge.setConfig({ token: "a.b.c" });
    const made = await bridge.sessions.new();
    await bridge.sessions.update(made.id, { model: "kimi-k3" });
    const result = await bridge.agent.run([{ role: "user", content: "hello" }], "main", { model: "kimi-k3", sessionId: made.id, requestId: "truncated-test" });
    assert(result.done === false && result.error && result.text === "Partial answer", "truncated response was completed or lost");
    assert(result.engine.responses[0]?.reportedModel === "kimi-k3", "partial engine receipt was lost");
    const restored = await bridge.sessions.load(made.id);
    assert(restored.messages.at(-1).content === "Partial answer", "partial answer was not persisted");
    return "partial text and receipt kept; no false completion";
  });

  await check("a stream completion marker without a trailing newline is accepted", async () => {
    const bridge = loadMobileSurface(async (url) => String(url).includes("/api/gateway/chat")
      ? new Response('data: {"choices":[{"delta":{"content":"Complete"}}]}\ndata: [DONE]', { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response("{}", { status: 200 }));
    await bridge.setConfig({ token: "a.b.c" });
    const result = await bridge.agent.run([{ role: "user", content: "hello" }], "main", { model: "kimi-k3" });
    assert(result.done && result.text === "Complete", "final frame without newline was dropped");
    return "EOF residue handled";
  });

  await check("reminders schedule through the system and come back in order; the camera roll keeps a verdict per lot", async () => {
    const scheduled = [], cancelled = []; const prefs = new Map();
    const cap = { Plugins: {
      Preferences: { get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }), set: async ({ key, value }) => { prefs.set(key, value); }, remove: async ({ key }) => { prefs.delete(key); } },
      LocalNotifications: { checkPermissions: async () => ({ display: "granted" }), requestPermissions: async () => ({ display: "granted" }),
        schedule: async ({ notifications }) => { scheduled.push(...notifications); }, cancel: async ({ notifications }) => { cancelled.push(...notifications.map((n) => n.id)); },
        getPending: async () => ({ notifications: scheduled.filter((n) => !cancelled.includes(n.id)) }),
        addListener: () => ({ remove() {} }) },
    } };
    const bridge = loadMobileSurface(() => { throw new TypeError("no network in this check"); }, cap);
    const past = await bridge.reminders.add({ lot: "260910-01", title: "Check 260910-01", at: Date.now() - 1000 });
    assert(past.ok === false && /past/.test(past.error), "a reminder in the past was accepted");
    const later = await bridge.reminders.add({ lot: "260910-01", title: "Check 260910-01", body: "Blue oyster · colonizing", at: Date.now() + 14 * 86400000 });
    const sooner = await bridge.reminders.add({ lot: "260910-02", title: "Check 260910-02", at: Date.now() + 3 * 86400000 });
    assert(later.ok && sooner.ok && later.native === true, `reminders were refused: ${JSON.stringify([later, sooner])}`);
    assert(scheduled.length === 2 && scheduled.every((n) => Number.isInteger(n.id) && n.id < 2 ** 31 && n.schedule && n.schedule.at instanceof Date), "the plugin did not get two int32-id notifications with a date");
    const list = await bridge.reminders.list();
    assert(list.length === 2 && list[0].lot === "260910-02", `list is not soonest first: ${JSON.stringify(list.map((r) => r.lot))}`);
    // pending reads what the SYSTEM holds, soonest first, with a millisecond
    // time, so Diagnostics can show that iOS accepted the schedule.
    const pend = await bridge.reminders.pending();
    assert(pend.native === true && pend.notifications.length === 2 && pend.notifications[0].id === sooner.reminder.id && pend.notifications.every((n) => Number.isInteger(n.at)), `pending did not mirror the system: ${JSON.stringify(pend)}`);
    await bridge.reminders.remove(sooner.reminder.id);
    assert(cancelled.includes(sooner.reminder.id) && (await bridge.reminders.list()).length === 1, "remove did not cancel with the system and drop the row");
    assert((await bridge.reminders.pending()).notifications.length === 1, "pending still lists a cancelled notification");
    const noPlugin = loadMobileSurface(() => { throw new TypeError("no network"); }, { Plugins: { Preferences: cap.Plugins.Preferences } });
    const none = await noPlugin.reminders.pending();
    assert(none.native === false && none.notifications.length === 0, "without the plugin, pending must say so instead of failing");
    const c = await bridge.camera.add({ lot: "260910-01", verdict: "Healthy colonisation, no contamination. Move to fruiting in about a week.", thumb: "data:image/jpeg;base64,/9j/4AAQ" });
    assert(c.ok && c.entry.thumb.startsWith("data:image/"), "the roll dropped a small thumbnail");
    const bad = await bridge.camera.add({ lot: "x", verdict: "v", thumb: "javascript:alert(1)" });
    assert(bad.ok && bad.entry.thumb === "", "a non-image thumb was kept");
    const roll = await bridge.camera.list();
    assert(roll.length === 2 && roll[0].lot === "x", "the roll is not newest first");
    return `2 reminders scheduled (int32 ids, soonest first), pending mirrors the system, 1 cancelled; roll keeps ${roll.length}, rejects non-image thumbs`;
  });

  await check("diagnostics record a run's request, response and ending, and a failed fetch names itself", async () => {
    const prefs = new Map();
    const cap = { Plugins: { Preferences: { get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }), set: async ({ key, value }) => { prefs.set(key, value); }, remove: async ({ key }) => { prefs.delete(key); } } } };
    let mode = "ok";
    const bridge = loadMobileSurface(async (url, init = {}) => {
      if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
      if (mode === "down") throw new TypeError("Load failed");
      return new Response('data: {"choices":[{"delta":{"content":"Fine."}}]}\ndata: [DONE]\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    }, cap);
    await bridge.diag.clear();
    await bridge.setConfig({ token: "header." + Buffer.from('{"email":"grower@example.com","tier":"pro","exp":9999999999}').toString("base64") + ".sig" });
    await bridge.agent.run([{ role: "user", content: "hello" }]);
    let rows = await bridge.diag.list();
    const kinds = rows.map((r) => r.k);
    assert(kinds.includes("run:start") && kinds.includes("net:fetch") && kinds.includes("net:response") && kinds.includes("net:stream-end") && kinds.includes("run:final"), `a good run recorded ${JSON.stringify(kinds)}`);
    assert(rows[0].t >= rows[rows.length - 1].t, "the list is not newest first");
    mode = "down";
    const r = await bridge.agent.run([{ role: "user", content: "hello again" }]);
    rows = await bridge.diag.list();
    const threw = rows.find((x) => x.k === "net:fetch-threw");
    assert(threw && /Load failed/.test(threw.d), `the failed fetch was not recorded: ${JSON.stringify(rows.slice(0, 4))}`);
    assert(rows.some((x) => x.k === "run:error") && r.done === false, "the failed run did not end as an error");
    await bridge.diag.note("page:error", "something the page threw");
    assert((await bridge.diag.list())[0].k === "page:error", "a page note did not land on top");
    await bridge.diag.clear();
    assert((await bridge.diag.list()).length === 0, "clear left entries");
    return `${kinds.length} entries for a good run; a dead network shows as net:fetch-threw Load failed`;
  });

  await check("a failed turn is one sentence in the app's voice; the raw error goes to the console and Diagnostics only", async () => {
    // 1.1. The founder watched a grower be shown the gateway's error dictionary
    // when the vision model was overloaded. Four ways a turn fails, three
    // sentences, and the raw text in exactly two places a person can read it
    // from: the console and the Diagnostics ring.
    const token = "header." + Buffer.from('{"email":"grower@example.com","tier":"personal","exp":9999999999}').toString("base64") + ".sig";
    const RAW = {
      budget: () => new Response('{"detail":{"error":"budget_exhausted","message":"Monthly reading budget used"}}', { status: 429 }),
      busy: () => new Response('data: {"error":{"type":"overloaded_error","message":"Overloaded"}}\ndata: [DONE]\n', { status: 200, headers: { "content-type": "text/event-stream" } }),
      five: () => new Response('{"detail":"upstream unavailable"}', { status: 503 }),
      net: () => { throw new TypeError("Load failed"); },
    };
    const WANT = {
      budget: "This month's reading budget is used up. It resets on the first.",
      busy: "The reader is busy. Try again in a moment.",
      five: "The reading did not come back. Try again.",
      net: "The reading did not come back. Try again.",
    };
    const seen = [];
    for (const [mode, answer] of Object.entries(RAW)) {
      const bridge = loadMobileSurface(async (url) => (String(url).includes("/api/gateway/chat") ? answer() : new Response("{}", { status: 200 })));
      const log = loadMobileSurface.lastConsole;
      await bridge.setConfig({ token });
      const events = [];
      bridge.agent.onEvent((ev) => events.push(ev));
      const r = await bridge.agent.run([{ role: "user", content: "What is this?" }]);
      const err = events.find((e) => e.type === "error");
      assert(err, `${mode}: no error event`);
      assert(err.text === WANT[mode], `${mode}: said ${JSON.stringify(err.text)}`);
      assert(r.done === false && r.error === WANT[mode], `${mode}: the run's own error is ${JSON.stringify(r.error)}`);
      assert(!/HTTP \d|\{|overloaded_error|Load failed/.test(err.text), `${mode}: the raw error leaked into the transcript`);
      assert(log.some((l) => /turn failed/.test(l) && (/429|overloaded|503|Load failed/i.test(l))), `${mode}: the raw error did not reach the console: ${JSON.stringify(log)}`);
      const rows = await bridge.diag.list();
      assert(rows.some((x) => x.k === "run:error-raw" && /429|overloaded|503|Load failed/i.test(x.d)), `${mode}: Diagnostics did not keep the raw error`);
      seen.push(`${mode} -> ${err.kind}`);
    }
    // Sentences the bridge itself writes pass through untouched.
    const h = loadMobileSurface.lastWindow.__croweHumanError;
    assert(h('Not signed in. Tap "Sign in with Crowe ID" to continue.').kind === "message", "an app-voice sentence was rewritten");
    assert(h("HTTP 502: Bad Gateway").text === WANT.five && h("stream broke: TypeError").text === WANT.five, "a 5xx or a broken stream did not read as a failed reading");
    return seen.join(", ");
  });

  await check("the phone starts on brisk pace with the developer chrome off, and remembers the switch", async () => {
    const bridge = loadMobileSurface();
    const c = await bridge.getConfig();
    assert(c.textPace === "brisk", `textPace defaults to ${c.textPace}`);
    assert(c.showUsage === false, `showUsage defaults to ${JSON.stringify(c.showUsage)}`);
    const after = await bridge.setConfig({ showUsage: true, textPace: "reading" });
    assert(after.showUsage === true && after.textPace === "reading", "the switch and the pace did not persist through setConfig");
    return "brisk, quiet; both settable";
  });

  await check("crowePhone.publicJson reads a public gateway route once a minute and answers null when it cannot", async () => {
    let calls = 0;    // founders reads only: the bridge's boot also fetches build.json through the same fetch
    const bridge = loadMobileSurface(async (url) => { if (String(url).includes("/api/public/founders")) calls++; return String(url).includes("/api/public/founders")
      ? new Response('{"spots":100,"taken":0,"founders":[]}', { status: 200 }) : new Response("", { status: 404 }); });
    await bridge.getConfig();
    const phone = loadMobileSurface.lastWindow.crowePhone;
    const a = await phone.publicJson("/api/public/founders");
    const b = await phone.publicJson("/api/public/founders");
    assert(a && a.spots === 100 && b === a && calls === 1, `expected one fetch and a cached answer, got ${calls} call(s): ${JSON.stringify([a, b])}`);
    assert((await phone.publicJson("/api/public/missing")) === null, "a 404 did not answer null");
    const down = loadMobileSurface(async () => { throw new TypeError("Load failed"); });
    await down.getConfig();
    assert((await loadMobileSurface.lastWindow.crowePhone.publicJson("/api/public/founders")) === null, "a dead network did not answer null");
    return "1 fetch for 2 reads; 404 and no network read as null";
  });

  await check("gates.list and gates.decide speak the relay contract with the Crowe ID bearer, refresh once on 401, and report 409/410/unreachable plainly", async () => {
    const seen = [];
    let mode = "ok", gate = { id: "g_1", status: "pending", title: "Run a command", evidence_hash: "h1" };
    const answer = (status, body) => ({ status, ok: status < 300, text: async () => JSON.stringify(body), json: async () => body });
    const relay = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("/protocol/openid-connect/token")) return answer(200, { access_token: "fresh", refresh_token: "r2" });
      if (!u.startsWith("http://127.0.0.1:8788")) throw new TypeError("unexpected fetch " + u);
      seen.push({ url: u, method: init.method, auth: init.headers && init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
      if (mode === "down") throw new TypeError("Load failed");
      if (init.headers.Authorization === "Bearer stale") return answer(401, { error: "unauthorized" });
      if (u.endsWith("/v1/gates?status=pending")) return answer(200, { gates: [gate] });
      if (u.endsWith("/decision")) {
        if (mode === "409") return answer(409, { error: "already_decided", gate: { ...gate, status: "denied", decided_via: "desktop" } });
        if (mode === "410") return answer(410, { error: "expired", gate: { ...gate, status: "expired" } });
        return answer(200, { gate: { ...gate, status: "approved", decided_via: "phone" } });
      }
      return answer(404, {});
    };
    // Signed out: no request leaves the phone, and the list says so.
    let bridge = loadMobileSurface(relay);
    await bridge.setConfig({ gatesUrl: "http://127.0.0.1:8788" });
    let r = await bridge.gates.list();
    assert(r.ok === false && r.signedIn === false && r.gates.length === 0 && seen.length === 0, `signed-out list: ${JSON.stringify(r)} after ${seen.length} request(s)`);
    // Signed in.
    bridge = loadMobileSurface(relay);
    await bridge.setConfig({ gatesUrl: "http://127.0.0.1:8788", token: "good", refreshToken: "r1" });
    r = await bridge.gates.list();
    assert(r.ok && r.signedIn && r.gates.length === 1 && r.gates[0].id === "g_1", `list: ${JSON.stringify(r)}`);
    assert(seen[0].auth === "Bearer good" && seen[0].method === "GET", `list request: ${JSON.stringify(seen[0])}`);
    let d = await bridge.gates.decide("g_1", "approve", "h1");
    const sent = seen[seen.length - 1];
    assert(d.ok && d.gate.status === "approved", `decide: ${JSON.stringify(d)}`);
    assert(sent.url.endsWith("/v1/gates/g_1/decision") && sent.method === "POST" && sent.body.decision === "approve" && sent.body.via === "phone" && sent.body.evidence_hash === "h1", `decision request: ${JSON.stringify(sent)}`);
    d = await bridge.gates.decide("g_1", "anything-else", "");
    assert(seen[seen.length - 1].body.decision === "deny" && !("evidence_hash" in seen[seen.length - 1].body), "an unknown decision must read as deny, with no empty hash");
    mode = "409"; d = await bridge.gates.decide("g_1", "approve", "h1");
    assert(d.ok === false && d.status === 409 && d.error === "already_decided" && d.gate.decided_via === "desktop", `409: ${JSON.stringify(d)}`);
    mode = "410"; d = await bridge.gates.decide("g_1", "approve", "h1");
    assert(d.ok === false && d.status === 410 && d.error === "expired", `410: ${JSON.stringify(d)}`);
    mode = "down"; d = await bridge.gates.decide("g_1", "approve", "h1");
    assert(d.ok === false && d.status === 0 && d.error === "unreachable", `unreachable decide: ${JSON.stringify(d)}`);
    r = await bridge.gates.list();
    assert(r.ok === false && r.signedIn === true && r.gates.length === 0, `unreachable list must not read as signed out: ${JSON.stringify(r)}`);
    // A stale token refreshes once and the retry carries the fresh one.
    mode = "ok"; seen.length = 0;
    bridge = loadMobileSurface(relay);
    await bridge.setConfig({ gatesUrl: "http://127.0.0.1:8788", token: "stale", refreshToken: "r1" });
    r = await bridge.gates.list();
    assert(r.ok && seen.length === 2 && seen[0].auth === "Bearer stale" && seen[1].auth === "Bearer fresh", `refresh path: ${JSON.stringify(seen)}`);
    // A relay URL that is not https or loopback never receives the bearer.
    seen.length = 0;
    bridge = loadMobileSurface(async (url) => { seen.push(String(url)); throw new TypeError("offline"); });
    await bridge.setConfig({ gatesUrl: "http://evil.example.com", token: "good" });
    await bridge.gates.list();
    const gateCalls = seen.filter((u) => u.includes("/v1/gates"));
    assert(gateCalls.length === 1 && gateCalls[0].startsWith("https://gates.crowelogic.com/"), `a plaintext relay URL was used: ${JSON.stringify(seen)}`);
    return "bearer, refresh, 409, 410, unreachable, signed-out, and URL guard";
  });

  await check("Delete account opens the Crowe ID account page and signs the phone out only once the account is gone", async () => {
    // App Store guideline 5.1.1(v). The deletion happens on the account page;
    // the bridge learns the outcome by asking the realm for a fresh token when
    // the browser sheet closes. Refused refresh = the user is gone = sign out.
    // A refresh that succeeds means they only looked, and they stay signed in.
    const makeCapacitor = (opened, fired) => { const prefs = new Map(); return { Plugins: {
      Preferences: {
        get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
        set: async ({ key, value }) => { prefs.set(key, value); },
        remove: async ({ key }) => { prefs.delete(key); },
      },
      Browser: {
        open: async ({ url }) => { opened.push(url); },
        addListener: (name, cb) => { fired[name] = cb; return { remove() { fired[name] = null; } }; },
      },
    } }; };
    const tokenAnswer = (body, status = 200) => (url) => Promise.resolve({ status, text: async () => JSON.stringify(body), json: async () => body })
      .then((r) => { if (!String(url).includes("/protocol/openid-connect/token")) throw new TypeError("unexpected fetch " + url); return r; });

    // 1. The account was deleted: Keycloak refuses the refresh, the phone signs out.
    let opened = [], fired = {};
    let bridge = loadMobileSurface(tokenAnswer({ error: "invalid_grant", error_description: "Session not active" }, 400), makeCapacitor(opened, fired));
    await bridge.setConfig({ token: "a.b.c", refreshToken: "r1" });
    let pending = bridge.auth.deleteAccount();
    await new Promise((r) => setTimeout(r, 20));
    assert(opened.length === 1 && /\/realms\/crowe\/account\/$/.test(opened[0]), `opened ${JSON.stringify(opened)} instead of the account console`);
    assert(typeof fired.browserFinished === "function", "no browserFinished listener was registered before the sheet opened");
    fired.browserFinished();
    let r = await pending;
    assert(r.deleted === true, `expected deleted:true, got ${JSON.stringify(r)}`);
    assert((await bridge.auth.status()).user === null, "the phone is still signed in after the account was deleted");
    assert(!(await bridge.getConfig()).hasToken, "the access token survived the deletion");

    // 2. They only looked: the refresh succeeds and nothing is forgotten.
    opened = []; fired = {};
    bridge = loadMobileSurface(tokenAnswer({ access_token: "x.y.z", refresh_token: "r2" }), makeCapacitor(opened, fired));
    await bridge.setConfig({ token: "a.b.c", refreshToken: "r1" });
    pending = bridge.auth.deleteAccount();
    await new Promise((r) => setTimeout(r, 20));
    fired.browserFinished();
    r = await pending;
    assert(r.deleted === false, `expected deleted:false, got ${JSON.stringify(r)}`);
    assert((await bridge.getConfig()).hasToken, "a look at the account page signed the phone out");
    return "deleted -> signed out; looked -> still signed in";
  });

  await check("Delete account goes through the gateway when it can confirm the address, and falls back to the console on an older gateway", async () => {
    // Control plane 0.2.20: DELETE /api/auth/me with the typed email. The
    // harness has no window.prompt, which is why the check above still takes
    // the console route; here the prompt is supplied.
    const jwt = (claims) => "h." + Buffer.from(JSON.stringify(claims)).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_") + ".s";
    const token = jwt({ email: "grower@example.com", exp: Math.floor(Date.now() / 1000) + 3600 });
    const makeCap = (opened) => ({ Plugins: {
      Preferences: (() => { const prefs = new Map(); return { get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }), set: async ({ key, value }) => { prefs.set(key, value); }, remove: async ({ key }) => { prefs.delete(key); } }; })(),
      Browser: { open: async ({ url }) => { opened.push(url); }, addListener: (name, cb) => { setTimeout(() => cb(), 5); return { remove() {} }; } },
    } });
    const gateway = (status, body) => { const calls = []; const f = async (url, init = {}) => {
      if (String(url).includes("/api/auth/me")) { calls.push(init); return { status, ok: status >= 200 && status < 300, json: async () => body }; }
      if (String(url).includes("/protocol/openid-connect/token")) return { status: 400, text: async () => "{}", json: async () => ({ error: "invalid_grant" }) };
      throw new TypeError("unexpected fetch " + url); }; f.calls = calls; return f; };

    // 1. Confirmed and accepted: no browser sheet, tokens gone.
    let opened = []; let gw = gateway(200, { deleted: true });
    let bridge = loadMobileSurface(gw, makeCap(opened)); loadMobileSurface.lastWindow.prompt = () => "Grower@Example.com ";
    await bridge.setConfig({ token, refreshToken: "r1" });
    let r = await bridge.auth.deleteAccount();
    assert(r.deleted === true && r.opened === false, `native deletion did not report deleted: ${JSON.stringify(r)}`);
    assert(gw.calls.length === 1 && gw.calls[0].method === "DELETE" && /Bearer h\./.test(gw.calls[0].headers.Authorization) && JSON.parse(gw.calls[0].body).confirm === "Grower@Example.com", `the DELETE was not sent as expected: ${JSON.stringify(gw.calls)}`);
    assert(opened.length === 0, "the console opened although the gateway deleted the account");
    assert(!(await bridge.getConfig()).hasToken, "the access token survived a native deletion");

    // 2. The typed address does not match: nothing is sent, nothing opens.
    opened = []; gw = gateway(200, { deleted: true });
    bridge = loadMobileSurface(gw, makeCap(opened)); loadMobileSurface.lastWindow.prompt = () => "someone@else.com";
    await bridge.setConfig({ token, refreshToken: "r1" });
    r = await bridge.auth.deleteAccount();
    assert(r.deleted === false && /did not match/.test(r.error) && gw.calls.length === 0 && opened.length === 0, `a wrong address got through: ${JSON.stringify(r)}`);
    assert((await bridge.getConfig()).hasToken, "a refused confirmation signed the phone out");

    // 3. A protected account: the gateway's own words, still signed in.
    opened = []; gw = gateway(403, { detail: { message: "This account is protected while the app is in review." } });
    bridge = loadMobileSurface(gw, makeCap(opened)); loadMobileSurface.lastWindow.prompt = () => "grower@example.com";
    await bridge.setConfig({ token, refreshToken: "r1" });
    r = await bridge.auth.deleteAccount();
    assert(r.deleted === false && /protected/.test(r.error) && opened.length === 0, `the 403 was not surfaced in words: ${JSON.stringify(r)}`);
    assert((await bridge.getConfig()).hasToken, "a refused deletion signed the phone out");

    // 4. An older gateway (404): the console route, exactly as before.
    opened = []; gw = gateway(404, {});
    bridge = loadMobileSurface(gw, makeCap(opened)); loadMobileSurface.lastWindow.prompt = () => "grower@example.com";
    await bridge.setConfig({ token, refreshToken: "r1" });
    r = await bridge.auth.deleteAccount();
    assert(opened.length === 1 && /\/realms\/crowe\/account\/$/.test(opened[0]) && r.opened === true, `an older gateway did not fall back to the console: ${JSON.stringify({ r, opened })}`);
    return "200 -> deleted natively; mismatch -> nothing sent; 403 -> the gateway's words; 404 -> console fallback";
  });

  await check("a Shortcut's note is taken once, dispatched as crowe:intent, and stale notes are dropped", async () => {
    // CroweIntents.swift writes {kind, text, at} under the Preferences key
    // `intent`; the bridge reads it on launch and on foreground, clears it, and
    // hands it to the UI. A second read must find nothing.
    const prefs = new Map([["intent", JSON.stringify({ kind: "ask", text: "how wet should the substrate be", at: Date.now() })]]);
    const capacitor = { Plugins: { Preferences: {
      get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
      set: async ({ key, value }) => { prefs.set(key, value); },
      remove: async ({ key }) => { prefs.delete(key); },
    } } };
    const bridge = loadMobileSurface(fakeGateway([]), capacitor);
    const win = loadMobileSurface.lastWindow;
    const seen = [];
    if (typeof win.addEventListener === "function") win.addEventListener("crowe:intent", (e) => seen.push(e.detail));
    await new Promise((r) => setTimeout(r, 30));      // the boot read
    let note = await bridge.intents.take();            // already taken at boot, or taken now
    assert(!prefs.has("intent"), "the note was not cleared after being taken");
    assert(seen.length === 1 || note, `expected one crowe:intent (saw ${seen.length}) or a direct note`);
    if (seen.length) assert(seen[0].kind === "ask" && /substrate/.test(seen[0].text), `wrong detail ${JSON.stringify(seen[0])}`);
    assert((await bridge.intents.take()) === null, "a second take found a note");
    prefs.set("intent", JSON.stringify({ kind: "ask", text: "old", at: Date.now() - 11 * 60 * 1000 }));
    assert((await bridge.intents.take()) === null && !prefs.has("intent"), "a stale note was not dropped");
    return "taken once, cleared, stale dropped";
  });

  await check("a write to a phone: path updates the app's copy and only that", async () => {
    const bridge = loadMobileSurface(fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: '{"path":"phone:notes.md","content":"rewritten"}' } }] } }],
      [{ delta: { content: "Done." } }],
    ]));
    const win = loadMobileSurface.lastWindow;
    win.crowePhone.add("notes.md", "original");
    await bridge.setConfig({ token: "a.b.c", autonomy: "edit" });
    const off = await bridge.agent.onEvent(() => {});
    await bridge.agent.run([{ role: "user", content: "rewrite my note to say rewritten" }]);
    off();
    assert(win.crowePhone.get("notes.md") === "rewritten", "the store copy was not updated");
    // And below Edit, the same call is refused at the tool.
    const bridge2 = loadMobileSurface(fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "write_file", arguments: '{"path":"phone:notes.md","content":"sneaky"}' } }] } }],
      [{ delta: { content: "understood" } }],
    ]));
    const win2 = loadMobileSurface.lastWindow;
    win2.crowePhone.add("notes.md", "original");
    await bridge2.setConfig({ token: "a.b.c", autonomy: "readonly" });
    const seen2 = [];
    const off2 = await bridge2.agent.onEvent((ev) => seen2.push(ev));
    await bridge2.agent.run([{ role: "user", content: "rewrite it" }]);
    off2();
    assert(win2.crowePhone.get("notes.md") === "original", "a read-only turn rewrote the copy");
    const refusal = seen2.find((e) => e.type === "tool_result");
    assert(refusal && /refused/.test(String(refusal.result)), `the write was not refused: ${JSON.stringify(refusal)}`);
  });

  await check("an unsigned-in turn says so instead of failing silently", async () => {
    const bridge = loadMobileSurface(fakeGateway([[{ delta: { content: "never reached" } }]]));
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    const result = await bridge.agent.run([{ role: "user", content: "hello" }]);
    off();
    const error = seen.find((e) => e.type === "error");
    assert(error && /signed in/i.test(error.text), `the error event was ${JSON.stringify(error)}`);
    assert(!result.done, "an unauthenticated turn reported success");
  });

  await check("checkout opens Stripe only on the US App Store storefront, and plan says so before any button is drawn", async () => {
    // Epic v. Apple lets a US-storefront iOS app link out to buy on the web.
    // The storefront is StoreKit's (CroweStore), never the locale: every case
    // here runs with an en-US locale, so a GBR storefront refusing proves the
    // locale is not what decides. No plugin, no storefront, a throwing plugin,
    // Android, signed out, or a checkout URL that is not Stripe's all refuse
    // without opening anything.
    const jwt = (claims) => "h." + Buffer.from(JSON.stringify(claims)).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_") + ".s";
    const token = jwt({ email: "grower@example.com", crowe_tier: "free", exp: Math.floor(Date.now() / 1000) + 3600 });
    const run = async ({ platform = "ios", store = "USA", signedIn = true, url = "https://checkout.stripe.com/c/pay/cs_test_1" } = {}) => {
      const opened = [], posted = [];
      const prefs = new Map();
      const plugins = {
        Preferences: { get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }), set: async ({ key, value }) => { prefs.set(key, value); }, remove: async ({ key }) => { prefs.delete(key); } },
        Browser: { open: async ({ url: u }) => { opened.push(u); }, addListener: () => ({ remove() {} }) },
      };
      if (store === "throws") plugins.CroweStore = { storefront: async () => { throw new Error("storekit down"); } };
      else if (store !== null) plugins.CroweStore = { storefront: async () => ({ countryCode: store }) };
      const cap = { getPlatform: () => platform, isNativePlatform: () => true, Plugins: plugins };
      const fetchImpl = async (u, init = {}) => {
        if (!String(u).includes("crowe-checkout")) throw new TypeError("unexpected fetch " + u);
        posted.push({ url: String(u), body: init.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ url }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const bridge = loadMobileSurface(fetchImpl, cap);
      if (signedIn) await bridge.setConfig({ token });
      const plan = await bridge.billing.plan();
      const r = await bridge.billing.checkout("pro");
      return { r, plan, opened, posted };
    };

    let t = await run();
    assert(t.plan.buyHere === true, `plan did not offer a purchase on the US storefront: ${JSON.stringify(t.plan)}`);
    assert(t.r.ok && t.r.opened && !t.r.url, `US iOS did not open: ${JSON.stringify(t.r)}`);
    assert(t.opened.length === 1 && t.opened[0].startsWith("https://checkout.stripe.com/"), `opened ${JSON.stringify(t.opened)}`);
    assert(t.posted[0].body.slug === "pro" && t.posted[0].body.email === "grower@example.com", `posted ${JSON.stringify(t.posted)}`);

    for (const [label, opts] of [
      ["GBR storefront on an en-US phone", { store: "GBR" }],
      ["no storefront", { store: "" }],
      ["no CroweStore plugin", { store: null }],
      ["StoreKit error", { store: "throws" }],
      ["US Android", { platform: "android" }],
    ]) {
      t = await run(opts);
      assert(t.plan.buyHere === false, `${label}: plan offered a purchase: ${JSON.stringify(t.plan)}`);
      assert(!t.r.ok && t.opened.length === 0 && t.posted.length === 0, `${label} was not refused before any request: ${JSON.stringify(t)}`);
    }
    t = await run({ signedIn: false });
    assert(!t.r.ok && t.opened.length === 0 && t.posted.length === 0, `signed out was not refused: ${JSON.stringify(t)}`);
    t = await run({ url: "https://pay.crowelogic.com/c/pay/cs_live_1" });
    assert(t.r.ok && t.opened[0] === "https://pay.crowelogic.com/c/pay/cs_live_1", `the live custom checkout domain was refused: ${JSON.stringify(t)}`);
    for (const url of ["https://stripe.com.evil.example/pay", "https://pay.crowelogic.com.evil.example/c/pay", "http://pay.crowelogic.com/c/pay"]) {
      t = await run({ url });
      assert(!t.r.ok && t.opened.length === 0, `an off-Stripe URL was opened: ${url} ${JSON.stringify(t)}`);
    }
    return "USA opens Stripe; GBR, none, no plugin, StoreKit error, Android, signed-out, off-Stripe refuse";
  });

  // ─── Routing parity with the harness ─────────────────────────────────────────

  console.log("routing");
  const harnessSrc = read("harness.js");
  const bridgeSrc = read("mobile/src/mobile-bridge.js");
  const roleLines = (src) => (src.match(/\{ role: "[a-z-]+", match: \/.+\/i \},?/g) || []).map((l) => l.replace(/,$/, ""));

  await check("the role table is identical to the harness's", () => {
    const fromHarness = roleLines(harnessSrc), fromBridge = roleLines(bridgeSrc);
    assert(fromHarness.length, "no role table found in harness.js — this check has gone stale");
    assert(fromBridge.length === fromHarness.length,
      `harness has ${fromHarness.length} roles, mobile has ${fromBridge.length}`);
    for (let i = 0; i < fromHarness.length; i++) {
      assert(fromBridge[i] === fromHarness[i], `role ${i + 1} differs:\n  harness: ${fromHarness[i]}\n  mobile:  ${fromBridge[i]}`);
    }
    return `${fromHarness.length} roles`;
  });

  await check("the bridge model map is identical to the harness's", () => {
    const grab = (src) => (src.match(/BRIDGE_ROLE_MODEL = (\{[^}]*\})/) || [])[1];
    assert(grab(harnessSrc), "BRIDGE_ROLE_MODEL not found in harness.js");
    assert(grab(bridgeSrc) === grab(harnessSrc), `harness: ${grab(harnessSrc)}\nmobile:  ${grab(bridgeSrc)}`);
  });

  await check("the routed-role list is identical to main's", () => {
    // This one lives in main.js, not the harness: it is the list the desktop
    // resolves for the Home surface's routing card, which the phone renders too.
    const grab = (src) => (src.match(/ROUTED_ROLES = (\[[^\]]*\])/) || [])[1];
    const fromMain = grab(read("main.js"));
    assert(fromMain, "ROUTED_ROLES not found in main.js");
    assert(grab(bridgeSrc) === fromMain, `main.js: ${fromMain}\nmobile:  ${grab(bridgeSrc)}`);
  });

  // ─── Copy the phone rewrites ─────────────────────────────────────────────────

  console.log("copy");
  const uiSrc = read("mobile/src/mobile-ui.js");
  const rendererSrc = read("renderer/renderer.js");

  await check("every sentence mobile-ui rewrites still exists in the renderer", () => {
    const table = uiSrc.slice(uiSrc.indexOf("const COPY = ["), uiSrc.indexOf("function mobiliseCopy"));
    const needles = [...table.matchAll(/\["([^"]+)",/g)].map((m) => m[1]);
    assert(needles.length >= 3, "the COPY table could not be read — this check has gone stale");
    const missing = needles.filter((n) => !rendererSrc.includes(n));
    assert(!missing.length, `renderer.js no longer says:\n  ${missing.join("\n  ")}`);
    return `${needles.length} sentences`;
  });

  await check("the welcome the phone replaces is still the one in index.html", () => {
    const html = read("renderer/index.html");
    assert(html.includes('class="welcome"'), "the welcome block is gone from index.html");
    assert((html.match(/class="chip"/g) || []).length >= 3, "the welcome no longer offers three chips");
  });

  // ─── The www build ───────────────────────────────────────────────────────────

  console.log("www build");
  execFileSync(process.execPath, [path.join(root, "mobile", "scripts", "build-www.js")], { stdio: "pipe" });
  const built = read("mobile/www/index.html");

  await check("the packaged CSP permits only the explicit cloud terminal WebSocket host", () => {
    const policy = built.match(/connect-src\s+([^;]+)/);
    assert(policy, "packaged connect-src missing");
    const sources = policy[1].trim().split(/\s+/);
    assert(sources.includes("wss://computer.crowelogic.com"), "cloud PTY WebSocket blocked by packaged CSP");
    assert(sources.filter(s => /^wss?:/.test(s)).join(" ") === "wss://computer.crowelogic.com", "unexpected WebSocket permission");
  });

  await check("the bridge loads before anything that reads it", () => {
    /* Script TAGS, not filenames anywhere in the document. Matching the bare
       name meant any prose that named a script - an HTML comment explaining
       what renderer.js does was enough - counted as a load and put the order
       out. The tags are what the browser actually executes, and the optional
       query allows for the --dev cache-busting stamp. */
    const at = (file) => built.search(new RegExp(`<script src="${file.replace(/\./g, "\\.")}(\\?[^"]*)?"`));
    assert(at("mobile-bridge.js") > 0, "mobile-bridge.js was not injected");
    assert(at("mobile-bridge.js") < at("renderer.js"), "the bridge loads after renderer.js");
    assert(at("grow-schema.js") < at("mobile-bridge.js"), "the grow schema loads after the bridge that reads it");
    assert(at("renderer.js") < at("mobile-ui.js"), "the phone chrome loads before the renderer it decorates");
  });

  await check("nothing reaches for node_modules", () => {
    assert(!built.includes("node_modules"), "a node_modules path survived into www/index.html");
    const missing = ["viewport", "viewport-fit=cover", "mobile.css", "manifest.webmanifest"].filter((s) => !built.includes(s));
    assert(!missing.length, `www/index.html is missing: ${missing.join(", ")}`);
  });

  await check("the grow schema is browser-loadable", () => {
    const wrapped = read("mobile/www/grow-schema.js");
    const win = {};
    new Function("window", wrapped)(win);
    assert(win.CROWE_GROW && win.CROWE_GROW.GROW_TYPES.size, "the wrapped schema exposed no record types");
    return `${win.CROWE_GROW.GROW_TYPES.size} record types`;
  });

  await check("the OAuth redirect matches what the native projects registered", () => {
    const redirect = (bridgeSrc.match(/DEFAULT_REDIRECT = "([^"]+)"/) || [])[1];
    assert(redirect, "DEFAULT_REDIRECT not found in the bridge");
    const scheme = redirect.split("://")[0];
    const appId = JSON.parse(read("mobile/capacitor.config.json")).appId;
    assert(scheme === appId, `the redirect scheme (${scheme}) is not the app id (${appId})`);
    for (const [file, needle] of [
      ["mobile/ios/App/App/Info.plist", `<string>${scheme}</string>`],
      ["mobile/android/app/src/main/AndroidManifest.xml", `android:scheme="${scheme}"`],
    ]) {
      if (!fs.existsSync(path.join(root, file))) continue;   // platform not added in this checkout
      assert(read(file).includes(needle), `${file} does not register ${scheme}`);
    }
    return redirect;
  });

  await check("no plugin listener is treated as a promise", () => {
    // window.Capacitor.Plugins is the bridge the native side injects, not the
    // @capacitor/* JS packages. Those packages resolve a handle from
    // addListener; the injected proxy returns the handle synchronously. So
    // `App.addListener(...).then(h => ...)` is a TypeError on a device and
    // nowhere else — not in a browser with the packages loaded, not in any
    // test that stubs the plugins.
    //
    // It cost a real bug: the sign-in listener chained .then, the TypeError
    // threw inside a `new Promise` executor two lines above Browser.open, and
    // the rejection had no handler. Tapping "Sign in with Crowe ID" did
    // nothing at all — no browser, no error, no log. Promise.resolve() around
    // the call takes both shapes; this keeps it that way.
    const end = (src, open) => {          // index just past the matching ")"
      let depth = 0, quote = null;
      for (let i = open; i < src.length; i++) {
        const c = src[i], prev = src[i - 1];
        if (quote) { if (c === quote && prev !== "\\") quote = null; continue; }
        if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
        if (c === "(") depth += 1;
        else if (c === ")") { depth -= 1; if (depth === 0) return i + 1; }
      }
      throw new Error("unbalanced parentheses after addListener");
    };
    const found = [];
    for (const file of ["mobile/src/mobile-bridge.js", "mobile/src/mobile-ui.js"]) {
      const src = read(file);
      for (const m of src.matchAll(/\b(\w+)\.addListener\s*\(/g)) {
        const open = m.index + m[0].length - 1;
        const after = src.slice(end(src, open)).trimStart();
        assert(!/^\.(then|catch|finally)\b/.test(after),
          `${file}: ${m[1]}.addListener(...) is chained with ${after.slice(0, 6)} — ` +
          "the injected bridge returns the handle synchronously, so this throws on a device. " +
          "Wrap it: Promise.resolve(" + m[1] + ".addListener(...)).then(...)");
        found.push(`${m[1]} in ${path.basename(file)}`);
      }
    }
    assert(found.length, "no addListener calls found — did the bridge stop listening?");
    return `${found.length} listener(s) checked`;
  });

  await check("single-use grants are redeemed natively, not fetch-first", () => {
    // The gateway calls try fetch and fall back to CapacitorHttp when CORS
    // blocks them. That pattern is wrong for the token endpoint and it cost a
    // whole evening: a form-encoded POST is a CORS "simple request", so there
    // is no preflight to stop it leaving. Cross-origin from capacitor://
    // localhost the POST IS delivered and Keycloak spends the authorization
    // code; only the response is withheld for want of an
    // Access-Control-Allow-Origin header. fetch rejects, the fallback replays a
    // code that no longer exists, and sign-in dies on "Code not valid" having
    // already succeeded at the server. Refresh tokens rotate, so they burn the
    // same way.
    const src = read("mobile/src/mobile-bridge.js");
    const start = src.indexOf("async function tokenRequest");
    assert(start > -1, "tokenRequest is gone from the bridge");
    let depth = 0, quote = null, end = -1;
    for (let i = src.indexOf("{", start); i < src.length; i++) {
      const c = src[i], prev = src[i - 1];
      if (quote) { if (c === quote && prev !== "\\") quote = null; continue; }
      if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
      if (c === "{") depth += 1;
      else if (c === "}") { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    assert(end > -1, "could not find the end of tokenRequest");
    const body = src.slice(start, end);
    const native = body.indexOf("nativePost");
    const fetched = body.indexOf("fetch(");
    assert(native > -1, "tokenRequest no longer has a native path");
    assert(fetched === -1 || native < fetched,
      "tokenRequest reaches for fetch before the native stack. A cross-origin " +
      "POST still leaves the device and spends the code, so the native retry " +
      "then replays a code Crowe ID has already consumed. Redeem natively " +
      "whenever CapacitorHttp exists; keep fetch for `npm run serve` only.");
    return fetched === -1 ? "native only" : "native before fetch";
  });

  await check("cleartext is permitted to the tailnet and nowhere else", () => {
    /* Both platforms block plain HTTP by default, and the companion is the one
       exception: it is reached at a *.ts.net MagicDNS name, which resolves only
       inside the user's own tailnet, where WireGuard has already authenticated
       and encrypted the traffic.

       Each platform offers a one-line version of this fix that is the wrong
       one — NSAllowsArbitraryLoads on iOS, usesCleartextTraffic on Android —
       and both turn the protection off for every host, forever. They are easy
       to reach for, because the narrow fix looks like more work and the broad
       one makes the error go away just as fast. This fails on either.

       Learned on a device: an iOS pairing URL built from the 100.x address is
       refused whatever the plist says, because an exception domain matches
       names and never IP literals. */
    const plist = read("mobile/ios/App/App/Info.plist");
    assert(!/<key>NSAllowsArbitraryLoads<\/key>\s*<true\s*\/>/.test(plist),
      "Info.plist sets NSAllowsArbitraryLoads — that allows cleartext to every host. Scope it to ts.net instead.");
    assert(/<key>ts\.net<\/key>/.test(plist), "Info.plist has no ts.net exception; the companion cannot be reached over http");
    assert(/<key>NSIncludesSubdomains<\/key>\s*<true\s*\/>/.test(plist),
      "the ts.net exception does not include subdomains, so a MagicDNS name will not match");

    const manifest = read("mobile/android/app/src/main/AndroidManifest.xml");
    assert(!/android:usesCleartextTraffic="true"/.test(manifest),
      "AndroidManifest allows cleartext to every host. Use the network security config instead.");
    assert(/android:networkSecurityConfig="@xml\/network_security_config"/.test(manifest),
      "AndroidManifest does not reference the network security config, so its rules never apply");

    const netcfg = read("mobile/android/app/src/main/res/xml/network_security_config.xml");
    assert(/<base-config cleartextTrafficPermitted="false"/.test(netcfg),
      "the Android base config does not forbid cleartext, so the domain rule is not a narrowing");
    assert(/<domain includeSubdomains="true">ts\.net<\/domain>/.test(netcfg), "ts.net is not the permitted domain");
    return "ts.net only, on both platforms";
  });

    await check("the drawer stays open while typing a session name or brief", () => {
    // mobile-ui closes the drawer on any tap in the sessions list, so a row tap
    // navigates cleanly. The current session's name and brief fields live in
    // that same list (renderer.js drawSessionMeta) and must not close it.
    const ui = read("mobile/src/mobile-ui.js");
    const rr = read("renderer/renderer.js");
    assert(/className\s*=\s*"sess-meta"/.test(rr), "renderer no longer draws .sess-meta; update this check");
    assert(/closest\("\.sess-meta"\)/.test(ui), "mobile-ui closes the drawer on taps inside .sess-meta");
    return "editor taps ignored";
  });

  /* native-chrome.js against a scripted CroweChrome: a bridge call can reject
     or resolve late, and the native bar must still end up showing what the web
     tabs say, with the web bar back in charge whenever the native one is not. */
  function nativeChromeHarness(plugin) {
    const vm = require("vm");
    const observers = [];
    const classes = new Set(["mobile", "sidebar-collapsed"]);
    const props = {};
    const mk = (id, label, current) => ({ dataset: { id }, textContent: label, current,
      getAttribute: function (n) { return n === "aria-current" && this.current ? "true" : null; }, click() {} });
    const items = [mk("home", "Home", true), mk("chat", "Chat", false), mk("playground", "Playground", false)];
    const tabs = { querySelectorAll: () => items, querySelector: (s) => items.find((t) => s.includes(`"${t.dataset.id}"`)) };
    const body = { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      style: { setProperty: (k, v) => { props[k] = v; } }, appendChild() {} };
    const listeners = {};
    const sheet = { open: false, classList: { contains: (c) => c === "modal" } };
    plugin.addListener = (ev, fn) => { listeners[ev] = fn; return Promise.resolve({ remove() {} }); };
    const ctx = {
      window: {}, setTimeout, CSS: { escape: (s) => s },
      document: { getElementById: (id) => (id === "m-tabs" ? tabs : null), createElement: () => ({ style: {} }), body,
        querySelector: (s) => (s === ".modal:not(.hidden)" && sheet.open ? sheet : null) },
      getComputedStyle: () => ({ color: "rgb(160, 120, 40)" }),
      MutationObserver: class { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} },
    };
    ctx.window.Capacitor = { isNativePlatform: () => true, Plugins: { CroweChrome: plugin } };
    vm.runInNewContext(read("mobile/src/native-chrome.js"), ctx);
    const select = (id) => { items.forEach((t) => { t.current = t.dataset.id === id; }); observers.forEach((o) => o.fn([])); };
    const toggleSheet = (open) => { sheet.open = open; observers.forEach((o) => o.fn([{ target: sheet }])); };
    return { classes, props, listeners, select, items, toggleSheet, notify: () => observers.forEach((o) => o.fn([])) };
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await check("drawer footer is clear of native tabs and late native taps cannot close it", async () => {
    let hidden = null, taps = 0;
    const h = nativeChromeHarness({ setTabs: async () => ({ height: 83 }), setCurrent: async () => {},
      setHidden: async s => { hidden = s.hidden; }, haptic: async () => {} });
    h.items[0].click = () => { taps++; };
    await sleep(20);
    h.classes.delete("sidebar-collapsed"); h.notify(); await sleep(20);
    assert(hidden === true, "native Home tab covers the lower-left drawer footer");
    h.listeners.tabSelected({ id: "home" }); await sleep(20);
    assert(taps === 0, "a late native tap navigated under the drawer");
    h.toggleSheet(true); h.classes.add("sidebar-collapsed"); h.notify(); await sleep(20);
    assert(hidden === true, "opening Settings from the drawer exposed native tabs");
    h.toggleSheet(false); await sleep(20);
    assert(hidden === false, "native navigation did not return");
  });

  await check("billing uses the authenticated portal_url contract and rejects foreign hosts", async () => {
    let address = "https://billing.stripe.com/p/session/test_fixture", opened = [], requests = 0;
    const bridge = loadMobileSurface(async (url, init) => {
      if (!String(url).includes("/api/billing/portal/self")) return new Response("{}");
      requests++;
      assert(init.method === "POST" && init.headers.Authorization === "Bearer fixture-token", "portal request lost its identity");
      return new Response(JSON.stringify({ portal_url: address }), { status: 200 });
    });
    loadMobileSurface.lastWindow.open = url => opened.push(url);
    await bridge.setConfig({ token: "fixture-token" });
    assert((await bridge.license.billing()).ok && opened[0] === address, "valid backend portal did not open");
    for (address of ["http://billing.stripe.com/p/session/x", "https://evil.example/p/session/x", "https://billing.stripe.com.evil.example/p/session/x", "https://user@billing.stripe.com/p/session/x"]) {
      assert((await bridge.license.billing()).error, "untrusted portal accepted");
    }
    assert(opened.length === 1, "invalid portal opened a browser");
    const before = requests;
    assert((await bridge.license.billing({ emailVerification: true })).ok, "email verification portal failed");
    assert(requests === before && opened[1] === require("../renderer/billing-portal").EMAIL_LOGIN, "email portal used untrusted or authenticated data");
  });

  await check("offline sign-out finishes and an older refresh cannot sign the phone back in", async () => {
    let completeRefresh, started;
    const began = new Promise(resolve => { started = resolve; });
    const bridge = loadMobileSurface(async url => {
      if (String(url).endsWith("/revoke")) return new Promise(() => {});
      if (String(url).endsWith("/token")) { started(); return new Promise(resolve => { completeRefresh = resolve; }); }
      return new Response("{}");
    });
    await bridge.setConfig({ token: "old", refreshToken: "fixture-refresh" });
    const pending = bridge.billing.refresh(); await began;
    const result = await Promise.race([bridge.auth.logout(), sleep(500).then(() => ({ timeout: true }))]);
    assert(result.ok && !result.timeout, "sign-out waited for the network");
    completeRefresh(new Response(JSON.stringify({ access_token: "resurrected", refresh_token: "rotated" })));
    await pending;
    assert(!(await bridge.getConfig()).hasToken && !(await bridge.auth.status()).user, "late refresh restored a signed-out account");
  });

  await check("sign-out reports a secure-storage refusal instead of reloading into an old account", async () => {
    const bridge = loadMobileSurface(async () => new Response("{}"));
    await bridge.setConfig({ token: "fixture-access", refreshToken: "fixture-refresh" });
    const win = loadMobileSurface.lastWindow;
    let strictWrites = 0;
    win.croweVault = { handles: key => key === "config", set: async (_key, _value, options) => {
      assert(options?.strict === true, "sign-out did not require the actual secure store");
      strictWrites++;
      throw new Error("fixture storage refusal");
    } };
    const result = await bridge.auth.logout();
    assert(result.error && !result.ok && strictWrites === 2, "secure storage failure was reported as success");
    assert(!(await bridge.getConfig()).hasToken, "in-memory access remained active");
  });

  await check("native tabs recover from a rejected setTabs and hand navigation back meanwhile", async () => {
    let calls = 0;
    const plugin = { setTabs: async () => { if (++calls === 1) throw new Error("no host view"); return { height: 83 }; },
      setCurrent: async () => {}, setHidden: async () => {}, haptic: async () => {} };
    const h = nativeChromeHarness(plugin);
    await sleep(50);
    assert(!h.classes.has("native-tabs"), "the spacer claimed a native bar after setTabs rejected");
    await sleep(700);
    assert(calls >= 2, "a rejected setTabs was never retried");
    assert(h.classes.has("native-tabs"), "the retry succeeded but native-tabs was not set");
    assert(h.props["--native-tab-h"] === "83px", `reserved height ${h.props["--native-tab-h"]}`);
    return `${calls} setTabs calls, spacer 83px`;
  });

  await check("native tab selection is serialised and lands on the last web state", async () => {
    let inFlight = 0, overlap = false; const seen = [];
    const plugin = { setTabs: async () => ({ height: 83 }), setHidden: async () => {}, haptic: async () => {},
      setCurrent: async ({ id }) => { if (++inFlight > 1) overlap = true; await sleep(id === "chat" ? 60 : 5); seen.push(id); inFlight--; } };
    const h = nativeChromeHarness(plugin);
    await sleep(20);
    h.select("chat"); h.select("playground"); h.select("home"); h.select("playground");
    await sleep(250);
    assert(!overlap, "two setCurrent calls were in flight at once");
    assert(seen[seen.length - 1] === "playground", `native bar ended on ${seen[seen.length - 1]}, not playground`);
    return `calls: ${seen.join(" -> ")}`;
  });

  await check("approval hides native tabs, blocks taps, and preserves keyboard hiding", async () => {
    let hidden = null, taps = 0;
    const plugin = { setTabs: async () => ({ height: 83 }), setCurrent: async () => {},
      setHidden: async (s) => { hidden = s.hidden; }, haptic: async () => {} };
    const h = nativeChromeHarness(plugin);
    h.items[1].click = () => { taps++; };
    await sleep(20);
    h.classes.add("approval-open"); h.notify(); await sleep(20);
    assert(hidden === true, "approval left the native tabs visible");
    h.listeners.tabSelected({ id: "chat" }); await sleep(20);
    assert(taps === 0, "native tab navigated behind approval");
    h.classes.add("kb-open"); h.classes.delete("approval-open"); h.notify(); await sleep(20);
    assert(hidden === true, "dismissal exposed tabs over the keyboard");
    h.classes.delete("kb-open"); h.notify(); await sleep(20);
    assert(hidden === false, "tabs did not return after dismissal");
    return "approval and keyboard visibility compose; modal taps ignored";
  });

  await check("an open sheet (Settings) hides the native tabs so its buttons are not under them", async () => {
    let hidden = null;
    const plugin = { setTabs: async () => ({ height: 83 }), setCurrent: async () => {},
      setHidden: async (s) => { hidden = s.hidden; }, haptic: async () => {} };
    const h = nativeChromeHarness(plugin);
    await sleep(20);
    assert(hidden === false, `tabs start hidden=${hidden}`);
    h.toggleSheet(true); await sleep(20);
    assert(hidden === true, "Settings left the native tabs over its action row");
    h.toggleSheet(false); await sleep(20);
    assert(hidden === false, "tabs did not return after Settings closed");
    return "sheet open -> hidden, closed -> shown";
  });

  await check("native bar geometry changes move the web spacer", async () => {
    const plugin = { setTabs: async () => ({ height: 83 }), setCurrent: async () => {}, setHidden: async () => {}, haptic: async () => {} };
    const h = nativeChromeHarness(plugin);
    await sleep(20);
    assert(typeof h.listeners.geometry === "function", "native-chrome does not listen for geometry");
    h.listeners.geometry({ height: 53 });
    assert(h.props["--native-tab-h"] === "53px", `spacer stayed at ${h.props["--native-tab-h"]} after rotation`);
    return "83px -> 53px";
  });

  await check("dictation refuses to start natively without permission, and stops when the app leaves the foreground", () => {
    const ios = read("mobile/ios/App/App/CroweSpeech.swift");
    assert(/guard self\.permissionState\(\) == "granted"/.test(ios), "CroweSpeech.start does not check permission itself");
    assert(/willResignActiveNotification/.test(ios) && /appWillResignActive\(\) \{ teardown\(notify: true\) \}/.test(ios),
      "CroweSpeech keeps listening after the app leaves the foreground");
    const ui = read("mobile/src/mobile-ui.js");
    const keyboard = read("mobile/src/crowe-keyboard.js");
    assert(/window\.croweKeyboard\?\.captureSpeech/.test(ui) && /begin\(Speech, "composer"/.test(ui), "the composer must use the shared speech permission lifecycle");
    assert(/perm\.speechRecognition !== "granted"/.test(keyboard), "shared dictation must stop on denied permission");
    return "iOS guarded";
  });

  await check("compose_message shows the exact draft and only opens the phone's composer", async () => {
    const draft = "Running 10 min late, start without me.";
    const bridge = loadMobileSurface(fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "compose_message", arguments: JSON.stringify({ channel: "text", to: ["+1 (602) 555-0100"], body: draft }) } }] } }],
      [{ delta: { content: "It is ready in Messages for you to send." } }],
    ]));
    const win = loadMobileSurface.lastWindow;
    win.location = {};
    const asked = [];
    win.__croweApprove = async (spec) => { asked.push(spec); return true; };
    await bridge.setConfig({ token: "a.b.c", autonomy: "edit" });
    const seen = [];
    const off = await bridge.agent.onEvent((ev) => seen.push(ev));
    await bridge.agent.run([{ role: "user", content: "text Sam I am late" }]);
    off();
    assert(asked.length === 1 && asked[0].kind === "message", `the draft was not put to the user: ${JSON.stringify(asked)}`);
    assert(asked[0].detail.includes(draft) && asked[0].detail.includes("+16025550100"), "the confirm did not show the exact text and recipient");
    assert(win.location.href === `sms:+16025550100?body=${encodeURIComponent(draft)}`, `opened ${win.location.href}`);
    const tr = seen.find((e) => e.type === "tool_result");
    assert(tr && /has not been sent/.test(String(tr.result)), `the model was told ${JSON.stringify(tr && tr.result)}`);

    // Declined: nothing opens, and the model hears it was refused.
    const bridge2 = loadMobileSurface(fakeGateway([
      [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "compose_message", arguments: JSON.stringify({ channel: "email", to: ["sam@example.com"], subject: "Late", body: draft }) } }] } }],
      [{ delta: { content: "Okay, not sent." } }],
    ]));
    const win2 = loadMobileSurface.lastWindow;
    win2.location = {};
    win2.__croweApprove = async () => false;
    await bridge2.setConfig({ token: "a.b.c", autonomy: "edit" });
    const seen2 = [];
    const off2 = await bridge2.agent.onEvent((ev) => seen2.push(ev));
    await bridge2.agent.run([{ role: "user", content: "email Sam" }]);
    off2();
    assert(!win2.location.href, "a declined draft still opened Mail");
    const tr2 = seen2.find((e) => e.type === "tool_result");
    assert(tr2 && /refused/.test(String(tr2.result)), "a declined draft was not reported as refused");
    return "confirm shows the exact text; composer opens only after yes; never claims sent";
  });

  await check("compose targets: iOS and Android sms forms, mailto, and bad recipients refused", () => {
    loadMobileSurface();
    const t = loadMobileSurface.lastWindow.__croweComposeTarget;
    assert(typeof t === "function", "composeTarget seam missing");
    assert(t({ channel: "text", to: ["+1 602 555 0100"], body: "hi there" }, "ios").url === "sms:+16025550100&body=hi%20there", "iOS single sms form");
    assert(t({ channel: "text", to: ["6025550100", "6025550101"], body: "x" }, "ios").url === "sms:/open?addresses=6025550100,6025550101&body=x", "iOS multi sms form");
    assert(t({ channel: "text", to: [], body: "x" }, "android").url === "sms:?body=x", "Android sms without recipient");
    const m = t({ channel: "email", to: ["a@b.co"], subject: "Hi & bye", body: "line1\nline2" }, "ios");
    assert(m.url === "mailto:a%40b.co?subject=Hi%20%26%20bye&body=line1%0Aline2", `mailto was ${m.url}`);
    assert(t({ channel: "text", to: ["sam@example.com"], body: "x" }, "ios").error, "an email address passed as a phone number");
    assert(t({ channel: "email", to: ["not an address"], body: "x" }, "ios").error, "a bad email address passed");
    assert(t({ channel: "fax", body: "x" }, "ios").error && t({ channel: "text", body: "  " }, "ios").error, "bad channel or empty body passed");
    return "url forms match the confirmed text";
  });

  await check("compose_message is offered above Plan only", async () => {
    const names = async (autonomy) => {
      const bodies = [];
      const bridge = loadMobileSurface(async (url, init = {}) => {
        if (!String(url).includes("/api/gateway/chat")) return new Response("{}", { status: 200 });
        bodies.push(JSON.parse(init.body || "{}"));
        return new Response('data: {"delta":{"content":"ok"}}\ndata: [DONE]\n', { status: 200, headers: { "content-type": "text/event-stream" } });
      });
      await bridge.setConfig({ token: "a.b.c", autonomy });
      await bridge.agent.run([{ role: "user", content: "hi" }]);
      return (bodies[0].tools || []).map((x) => x.function && x.function.name);
    };
    assert(!(await names("plan")).includes("compose_message"), "Plan was offered compose_message");
    assert((await names("readonly")).includes("compose_message"), "Read was not offered compose_message");
    return "plan: no; read and up: yes";
  });

  await check("the Crowe cloud computer pairs with the Crowe ID and the prompt says what it is", async () => {
    const prefs = new Map();
    const seen = [];
    const capacitor = { getPlatform: () => "ios", Plugins: {
      Preferences: {
        get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
        set: async ({ key, value }) => { prefs.set(key, value); },
        remove: async ({ key }) => { prefs.delete(key); },
      },
      CapacitorHttp: { request: async (opts) => {
        seen.push(opts);
        if (opts.url === "https://computer.crowelogic.com/v1/pair" && opts.method === "POST") {
          return { status: 200, data: JSON.stringify({ url: "https://computer.crowelogic.com", token: "ccm_test", deeplink: "x" }) };
        }
        if (opts.url === "https://computer.crowelogic.com/health") return { status: 200, data: '{"status":"ok"}' };
        if (String(opts.url).includes("/api/gateway/chat")) return { status: 200, data: 'data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n' };
        return { status: 200, data: "{}" };
      } },
    } };
    const bridge = loadMobileSurface(() => Promise.reject(new TypeError("Failed to fetch")), capacitor);
    await bridge.setConfig({ token: "a.b.c", autonomy: "execute" });
    const r = await bridge.remote.pairCloud();
    assert(r.ok && r.reachable && r.host === "https://computer.crowelogic.com", `pairCloud answered ${JSON.stringify(r)}`);
    const pair = seen.find((o) => o.url.endsWith("/v1/pair"));
    assert(pair.headers.Authorization === "Bearer a.b.c", "pairing did not carry the Crowe ID token");
    const health = seen.find((o) => o.url.endsWith("/health"));
    assert(health.headers.Authorization === "Bearer ccm_test", "the machine token was not used against the computer");
    const cfg = await bridge.getConfig();
    assert(cfg.remote.cloud === true && !JSON.stringify(cfg).includes("ccm_test"), "config leaked the machine token or missed the cloud flag");
    await bridge.agent.run([{ role: "user", content: "what can you run?" }]);
    const chat = seen.filter((o) => String(o.url).includes("/api/gateway/chat")).pop();
    const sys = (chat.data.messages || []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
    assert(/Crowe cloud computer/.test(sys) && /~\/persist/.test(sys) && !/Tailscale/.test(sys), "the prompt still describes a desktop over Tailscale");
    const tools = (chat.data.tools || []).map((t) => t.function.name);
    assert(tools.includes("run_command") && tools.includes("write_file"), `cloud tools missing: ${tools}`);

    // 402 from the plan gate becomes a readable upgrade note, and nothing is saved.
    const prefs2 = new Map();
    const bridge2 = loadMobileSurface(() => Promise.reject(new TypeError("Failed to fetch")), { getPlatform: () => "ios", Plugins: {
      Preferences: {
        get: async ({ key }) => ({ value: prefs2.has(key) ? prefs2.get(key) : null }),
        set: async ({ key, value }) => { prefs2.set(key, value); },
        remove: async ({ key }) => { prefs2.delete(key); },
      },
      CapacitorHttp: { request: async () => ({ status: 402, data: JSON.stringify({ detail: "The cloud computer needs the pro plan or higher." }) }) },
    } });
    await bridge2.setConfig({ token: "a.b.c" });
    const r2 = await bridge2.remote.pairCloud();
    assert(r2.upgrade && /pro plan/.test(r2.error), `402 answered ${JSON.stringify(r2)}`);
    assert(!(await bridge2.getConfig()).remote.configured, "a refused pairing was saved");
    return "Crowe ID pairs, machine token stays private, prompt names the cloud computer";
  });

  await check("the cloud terminal answers phone-mirror's session protocol from a WebSocket", async () => {
    const prefs = new Map(), posts = [], sockets = [];
    let delayTicket, delayPair;
    class FakeWS {
      constructor(url) { this.url = url; this.sent = []; sockets.push(this); setTimeout(() => this.onmessage && this.onmessage({ data: '{"type":"ready"}' }), 0); }
      send(d) { this.sent.push(typeof d === "string" ? d : Buffer.from(d).toString()); }
      close() { this.closedByUs = true; setTimeout(() => this.onclose && this.onclose({}), 0); }
      out(text) { this.onmessage({ data: new TextEncoder().encode(text).buffer }); }
      drop() { this.onclose && this.onclose({}); }
    }
    const capacitor = { getPlatform: () => "ios", Plugins: {
      Preferences: {
        get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
        set: async ({ key, value }) => { prefs.set(key, value); },
        remove: async ({ key }) => { prefs.delete(key); },
      },
      CapacitorHttp: { request: async (opts) => {
        posts.push(opts);
        if (delayPair && opts.url.endsWith("/v1/pair")) await delayPair;
        if (opts.url.endsWith("/v1/pair")) return { status: 200, data: JSON.stringify({ url: "https://computer.crowelogic.com", token: "ccm_test" }) };
        if (opts.url.endsWith("/v1/terminal/ticket")) {
          if (delayTicket) await delayTicket;
          const b = JSON.parse(opts.data);
          return { status: 200, data: JSON.stringify({ url: `wss://computer.crowelogic.com/v1/terminal?ticket=t-${posts.length}`, session: b.session }) };
        }
        return { status: 200, data: "{}" };
      } },
    } };
    const bridge = loadMobileSurface(() => Promise.reject(new TypeError("offline")), capacitor);
    const win = loadMobileSurface.lastWindow;
    win.WebSocket = FakeWS;
    await bridge.setConfig({ token: "a.b.c" });
    await bridge.remote.pairCloud();
    const tr = win.croweMirrorTransport;
    assert(tr.cloud() === true, "transport does not report cloud mode");
    const list0 = await tr.call("/sessions/list");
    assert(list0.data.canOpen && list0.data.sessions.length === 0 && list0.data.host === "Crowe cloud computer", `list was ${JSON.stringify(list0)}`);
    const opened = await tr.call("/sessions/open", { cols: 50, rows: 30, operationId: "op-12345678" });
    assert(opened.ok && opened.data.id === "term-1" && opened.data.controller.lease === 1, `open was ${JSON.stringify(opened)}`);
    const ticketPost = posts.find((o) => o.url.endsWith("/v1/terminal/ticket"));
    assert(ticketPost.headers.Authorization === "Bearer ccm_test" && JSON.parse(ticketPost.data).cols === 50, "the ticket was not bought with the machine token and size");
    const ws = sockets[0];
    assert(ws.sent[0] === '{"type":"resize","cols":50,"rows":30}', `first frame was ${ws.sent[0]}`);
    const p = { sessionId: "term-1", generation: opened.data.generation };
    const first = await tr.call("/sessions/poll", { ...p, after: -1, wait: 0 });
    assert(first.data.snapshot === "" && first.data.seq === 0, "the first poll did not start from a snapshot");
    // A waiting poll resolves as soon as output lands.
    const waiting = tr.call("/sessions/poll", { ...p, after: 0, wait: 4000 });
    setTimeout(() => ws.out("root@cloud:~# "), 5);
    const got = await waiting;
    assert(got.data.events.length === 1 && got.data.events[0].data === "root@cloud:~# " && got.data.seq === 1, `poll got ${JSON.stringify(got.data)}`);
    await tr.call("/sessions/input", { ...p, lease: 1, inputId: "i1", data: "ls\r" });
    assert(ws.sent.includes("ls\r"), "input did not reach the socket as bytes");
    await tr.call("/sessions/resize", { ...p, lease: 1, cols: 60, rows: 20 });
    assert(ws.sent.includes('{"type":"resize","cols":60,"rows":20}'), "resize was not sent");
    const rz = await tr.call("/sessions/poll", { ...p, after: 1, wait: 0 });
    assert(rz.data.events[0].type === "resize" && rz.data.events[0].cols === 60, "resize did not reach the screen");
    // Drop: the next poll reconnects with a fresh ticket and resyncs from the replay as a snapshot.
    ws.drop();
    const again = tr.call("/sessions/poll", { ...p, after: 2, wait: 0 });
    await new Promise((r) => setTimeout(r, 20));
    assert(sockets.length === 2, "no reconnect after a drop");
    const re = await again;
    assert(re.data.snapshot !== null, "a reconnect did not resync with a snapshot");
    sockets[1].out("REPLAYED");
    const after = await tr.call("/sessions/poll", { ...p, after: re.data.seq, wait: 0 });
    assert(after.data.events.some((e) => e.data === "REPLAYED"), "output after reconnect was lost");
    assert((await tr.call("/draft/get", { ...p, draftId: "x" })).error, "drafts should be refused in cloud mode");
    // Three at most, then close frees a slot and ends the shell.
    await tr.call("/sessions/open", { cols: 80, rows: 24 }); await tr.call("/sessions/open", { cols: 80, rows: 24 });
    const fourth = await tr.call("/sessions/open", { cols: 80, rows: 24 });
    assert(fourth.error && fourth.status === 429, "a fourth terminal opened");
    await tr.call("/sessions/close", p);
    assert(sockets[1].sent.some((d) => d.includes("exit\r")), "close did not end the shell");
    const gone = await tr.call("/sessions/poll", { ...p, after: 0, wait: 0 });
    assert(gone.status === 410, "a closed session still answered");
    assert((await tr.call("/sessions/list")).data.sessions.length === 2, "the closed terminal is still listed");
    const replacement = await tr.call("/sessions/open", { cols: 80, rows: 24 });
    sockets[1].drop(); // Late close from the previous occupant of term-1.
    assert((await tr.call("/sessions/list")).data.sessions.some((t) => t.generation === replacement.data.generation), "a late close removed the replacement");
    const waitingAtLogout = tr.call("/sessions/poll", { sessionId: replacement.data.id, generation: replacement.data.generation, after: 0, wait: 4000 });
    await new Promise((r) => setTimeout(r, 5));
    await bridge.auth.logout();
    assert((await waitingAtLogout).status === 410, "sign-out left a terminal poll alive");
    assert(sockets.slice(-3).every((socket) => socket.closedByUs), "sign-out left an open socket");
    await bridge.setConfig({ token: "d.e.f" });
    await bridge.remote.pairCloud();
    assert((await tr.call("/sessions/list")).data.sessions.length === 0, "previous terminals appeared after pairing again");
    let release;
    delayTicket = new Promise((resolve) => { release = resolve; });
    const opening = tr.call("/sessions/open");
    await new Promise((r) => setTimeout(r, 5));
    const beforeLogout = sockets.length;
    await bridge.auth.logout();
    release();
    assert((await opening).error && sockets.length === beforeLogout, "a late ticket opened a socket after logout");
    await bridge.setConfig({ token: "g.h.i" });
    delayPair = new Promise((resolve) => { release = resolve; });
    const pairing = bridge.remote.pairCloud();
    await new Promise((r) => setTimeout(r, 5));
    await bridge.auth.logout();
    release();
    assert((await pairing).error && !(await bridge.getConfig()).remote.configured, "a late pairing restored the machine after logout");
    return "open, input, resize, replay, slot reuse and sign-out";
  });

console.log(failures ? `\n${failures} check(s) failed` : "\nall mobile bridge checks passed");
  process.exit(failures ? 1 : 0);
})();
