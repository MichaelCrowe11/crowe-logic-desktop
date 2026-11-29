#!/usr/bin/env node
// Assembles mobile/www — the web payload Capacitor ships inside the iOS and
// Android shells — out of the desktop renderer plus the mobile layer in src/.
//
//   node scripts/build-www.js            build
//   node scripts/build-www.js --dev      build with a cache-busting stamp
//
// The renderer is copied, never forked. Every mobile-only difference is either
// a transform declared here or a file in src/, so a change to the desktop UI
// reaches the phone by rebuilding rather than by being ported twice. That is
// the same bargain gen-preview.js makes for the browser preview, and it is why
// the transforms below are assertions: if index.html stops containing what a
// transform is looking for, this script fails loudly instead of quietly
// shipping a www that is missing its bridge.
//
// www/ is generated and git-ignored. Do not edit anything in it.

const fs = require("fs");
const path = require("path");

const mobileDir = path.join(__dirname, "..");
const root = path.join(mobileDir, "..");
const src = path.join(mobileDir, "src");
const www = path.join(mobileDir, "www");
const dev = process.argv.includes("--dev");
const version = require(path.join(mobileDir, "package.json")).version;
const stamp = dev ? String(Date.now()) : version;

// Files copied verbatim: [from, to]. The renderer's own sources come first
// because everything else exists to serve them.
const COPY = [
  ["node_modules/@xterm/xterm/lib/xterm.js", "xterm.js"],
  ["node_modules/@xterm/xterm/css/xterm.css", "xterm.css"],
  ["node_modules/@xterm/addon-fit/lib/addon-fit.js", "addon-fit.js"],
  ["mobile/src/crowe-keyboard.js", "crowe-keyboard.js"],
  ["mobile/src/phone-mirror.js", "phone-mirror.js"],
  ["mobile/src/phone-mirror.css", "phone-mirror.css"],
  ...["rooms-web.js", "council.js", "council-ui.js", "rooms-local.js", "council.css"].map(f => ["renderer/" + f, f]),
  ["renderer/styles.css", "styles.css"],
  ["renderer/account.js", "account.js"],
  ["renderer/billing-portal.js", "billing-portal.js"],
  ["renderer/look.css", "look.css"],
  ["renderer/theme-bootstrap.js", "theme-bootstrap.js"],
  ["renderer/adopted-styles.js", "adopted-styles.js"],
  ["renderer/mark-geometry.js", "mark-geometry.js"],
  ["renderer/mark.js", "mark.js"],
  ["renderer/marks.js", "marks.js"],
  ["renderer/messages.js", "messages.js"],
  ["renderer/first-run.js", "first-run.js"],
  ["renderer/activity.js", "activity.js"],
  ["renderer/renderer.js", "renderer.js"],
  ["assets/mark-simple.svg", "assets/mark-simple.svg"],
  ["assets/gate-glyph.svg", "assets/gate-glyph.svg"],
  ["assets/gate-glyph-dark.svg", "assets/gate-glyph-dark.svg"],
  ["assets/icon.svg", "assets/icon.svg"],
  ["assets/mark-simple-dark.svg", "assets/mark-simple-dark.svg"],
  ["assets/wordmark-motion.svg", "assets/wordmark-motion.svg"],
  ["assets/wordmark-motion-sm.svg", "assets/wordmark-motion-sm.svg"],
  ["assets/wordmark-ink.svg", "assets/wordmark-ink.svg"],
  ["assets/wordmark-ink-sm.svg", "assets/wordmark-ink-sm.svg"],
  ["assets/cultivation-backdrop.png", "assets/cultivation-backdrop.png"],
  ["assets/icon.png", "assets/icon.png"],
  ["assets/fonts/fraunces-var.woff2", "assets/fonts/fraunces-var.woff2"],
  ["assets/fonts/inter-var.woff2", "assets/fonts/inter-var.woff2"],
  ["assets/fonts/jetbrains-mono-var.woff2", "assets/fonts/jetbrains-mono-var.woff2"],
  ["mobile/src/mobile.css", "mobile.css"],
  ["mobile/src/vault.js", "vault.js"],
  ["mobile/src/mobile-bridge.js", "mobile-bridge.js"],
  ["mobile/src/mobile-ui.js", "mobile-ui.js"],
  ["mobile/src/cloud-ai.js", "cloud-ai.js"],
  ["mobile/src/speak.js", "speak.js"],
  ["mobile/src/playground.js", "playground.js"],
  ["mobile/src/native-chrome.js", "native-chrome.js"],
  ["mobile/src/share-inbox.js", "share-inbox.js"],
  ["mobile/src/connectors.js", "connectors.js"],
  ["mobile/src/agents.js", "agents.js"],
  ["mobile/src/sessions.js", "sessions.js"],
  ["mobile/src/keystore.js", "keystore.js"],
  ["mobile/src/profile.js", "profile.js"],
];

// Assets whose query string gets the build stamp, so a reinstall over an older
// build never serves a stale stylesheet out of the webview's HTTP cache.
const BUSTED = [
  "account.js", "billing-portal.js",
  "crowe-keyboard.js", "phone-mirror.js", "phone-mirror.css", "xterm.js", "xterm.css", "addon-fit.js",
  "rooms-web.js", "council.js", "council-ui.js", "rooms-local.js", "council.css",
  "styles.css", "look.css", "theme-bootstrap.js", "adopted-styles.js", "mobile.css", "grow-schema.js", "vault.js", "mobile-bridge.js",
  "mark-geometry.js", "mark.js", "activity.js", "first-run.js", "messages.js", "marks.js", "renderer.js", "mobile-ui.js", "native-chrome.js", "cloud-ai.js", "speak.js", "playground.js", "share-inbox.js", "connectors.js", "agents.js", "sessions.js", "keystore.js", "profile.js",
];

const HEAD = `  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <meta name="apple-mobile-web-app-title" content="Crowe Logic" />
  <meta name="format-detection" content="telephone=no" />
  <meta name="color-scheme" content="light dark" />
  <meta name="theme-color" content="#F4F0E7" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#191919" media="(prefers-color-scheme: dark)" />
  <link rel="manifest" href="manifest.webmanifest" />
  <link rel="apple-touch-icon" href="assets/icon.png" />`;

// grow-schema.js is CommonJS shared by main and the harness. The mobile bridge
// validates a record the same way the desktop store does — same field list,
// same option sets, same date rule — so the file is wrapped rather than
// reimplemented. A second copy of these rules is a second thing to forget.
function wrapGrowSchema(source) {
  return `// GENERATED from grow-schema.js by mobile/scripts/build-www.js. Do not edit.
(function () {
  "use strict";
  const module = { exports: {} };
${source.replace(/^/gm, "  ")}
  window.CROWE_GROW = module.exports;
})();
`;
}

// Every transform states what it expects to find. A silent no-op here is a
// build that boots into the desktop bridge that does not exist on a phone.
function must(html, needle, what) {
  if (!html.includes(needle)) throw new Error(`index.html no longer contains ${what} (${needle})`);
  return html;
}

function buildIndex() {
  let html = fs.readFileSync(path.join(root, "renderer", "index.html"), "utf8");
  // The desktop talks to the gateway from the main process, so its page CSP can
  // keep connect-src at 'self'. The phone talks from the page: fetch must reach
  // api.crowelogic.com (the reply streams), id.crowelogic.com (token refresh)
  // and sense.crowelogic.com. Without this every reply falls back to the
  // native, whole-body request and arrives in one piece. The other half of
  // that fix lives on the gateway: its CORS allowlist carries the phone's
  // capacitor:// and https://localhost origins (control plane 0.2.18).
  // The Playground and cloud voices talk to the crowe-ai Worker (the BASE in
  // src/cloud-ai.js), which is not under crowelogic.com; without it here the
  // page refuses the fetch before it leaves the device and the pane reports
  // "Load failed" with nothing in the Worker's log.
  const csp = "connect-src 'self';";
  if (!html.includes(csp)) throw new Error(`index.html no longer carries the CSP connect-src this build widens (${csp})`);
  const cloud = fs.readFileSync(path.join(__dirname, "..", "src", "cloud-ai.js"), "utf8").match(/const BASE = "(https:\/\/[^"]+)"/);
  if (!cloud) throw new Error("src/cloud-ai.js no longer declares the Worker BASE this CSP must allow");
  const checkout = fs.readFileSync(path.join(__dirname, "..", "src", "mobile-bridge.js"), "utf8").match(/const CHECKOUT_URL = "(https:\/\/[^"]+)"/);
  if (!checkout) throw new Error("mobile-bridge.js must declare the checkout URL allowed by the phone CSP");
  // Native HTTPS ticket requests can succeed while the webview blocks the PTY.
  // Permit only the cloud terminal WebSocket host, not arbitrary wss endpoints.
  html = html.replace(csp, `connect-src 'self' https://*.crowelogic.com wss://computer.crowelogic.com ${new URL(cloud[1]).origin} ${new URL(checkout[1]).origin};`);

  must(html, '<meta charset="utf-8" />', "the charset meta");
  html = html.replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n${HEAD}`);

  // Bundle xterm for the authenticated mirror of the desktop-owned PTY.
  must(html, '<link rel="stylesheet" href="../node_modules/@xterm/xterm/css/xterm.css" />', "the xterm stylesheet");
  html = html.replace('../node_modules/@xterm/xterm/css/xterm.css', 'xterm.css');
  for (const [tag, file] of [['<script src="../node_modules/@xterm/xterm/lib/xterm.js"></script>', 'xterm.js'],
                     ['<script src="../node_modules/@xterm/addon-fit/lib/addon-fit.js"></script>', 'addon-fit.js']]) {
    must(html, tag, "an xterm script tag");
    html = html.replace(tag, `<script src="${file}"></script>`);
  }

  must(html, '<link rel="stylesheet" href="styles.css" />', "the stylesheet link");
  html = html.replace('<link rel="stylesheet" href="styles.css" />',
    '<link rel="stylesheet" href="styles.css" />\n  <link rel="stylesheet" href="mobile.css" />\n  <link rel="stylesheet" href="phone-mirror.css" />');

  // The bridge has to be installed before any renderer script reads
  // window.crowe, and mark-geometry.js is the first of them.
  must(html, '<script src="mark-geometry.js"></script>', "the mark-geometry script tag");
  html = html.replace('<script src="mark-geometry.js"></script>',
    '<script src="rooms-web.js"></script>\n  <script src="grow-schema.js"></script>\n  <script src="vault.js"></script>\n  <script src="mobile-bridge.js"></script>\n  <script src="crowe-keyboard.js"></script>\n  <script src="phone-mirror.js"></script>\n  <script src="mark-geometry.js"></script>');

  // The phone chrome mirrors controls the renderer wires up on load, so it goes
  // after renderer.js rather than before it.
  must(html, '<script src="renderer.js"></script>', "the renderer script tag");
  html = html.replace('<script src="renderer.js"></script>',
    '<script src="renderer.js"></script>\n  <script src="mobile-ui.js"></script>\n  <script src="native-chrome.js"></script>\n  <script src="cloud-ai.js"></script>\n  <script src="speak.js"></script>\n  <script src="playground.js"></script>\n  <script src="share-inbox.js"></script>\n  <script src="connectors.js"></script>\n  <script src="agents.js"></script>\n  <script src="sessions.js"></script>\n  <script src="keystore.js"></script>\n  <script src="profile.js"></script>');

  // The desktop's plan surfaces come out, the way the xterm tags do. plan.js
  // sells a subscription through Stripe, which is the app store's business on
  // a phone, so mobile-bridge.js answers billing.checkout with a stated refusal
  // and there is nothing here for this file to drive. Left in, the tag is a 404
  // in the webview, because plan.js is not in COPY and must not be.
  must(html, '<script src="plan.js"></script>', "the plan script tag");
  html = html.replace('  <script src="plan.js"></script>\n', "");

  html = html.split("../assets/").join("assets/");
  for (const asset of BUSTED) html = html.split(`"${asset}"`).join(`"${asset}?v=${stamp}"`);

  return html.replace("<!doctype html>\n", `<!doctype html>\n<!-- GENERATED by mobile/scripts/build-www.js from renderer/index.html. Do not edit. -->\n`);
}

const MANIFEST = {
  name: "Crowe Logic",
  short_name: "Crowe Logic",
  description: "Chat and a paired-computer workspace over the CroweLM gateway.",
  start_url: "index.html",
  display: "standalone",
  orientation: "portrait",
  background_color: "#f7f3ea",
  theme_color: "#f7f3ea",
  icons: [{ src: "assets/icon.png", sizes: "1024x1024", type: "image/png", purpose: "any maskable" }],
};

function copy(from, to) {
  const dest = path.join(www, to);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, from), dest);
}

function main() {
  fs.rmSync(www, { recursive: true, force: true });
  fs.mkdirSync(www, { recursive: true });

  for (const [from, to] of COPY) copy(from, to);

  fs.writeFileSync(path.join(www, "grow-schema.js"),
    wrapGrowSchema(fs.readFileSync(path.join(root, "grow-schema.js"), "utf8")));
  fs.writeFileSync(path.join(www, "manifest.webmanifest"), JSON.stringify(MANIFEST, null, 2) + "\n");
  fs.writeFileSync(path.join(www, "index.html"), buildIndex());
  // The shell reads its own version out of the bridge; handing it over as data
  // keeps the number in package.json rather than duplicated in a script.
  fs.writeFileSync(path.join(www, "build.json"),
    JSON.stringify({ version, builtFor: "capacitor", stamp }, null, 2) + "\n");

  /* The shell's script tags are the other allowlist. A renderer module added to
     index.html with a <script> tag but not to COPY above ships as a tag that
     points at nothing: the phone's webview logs a 404, the feature is silently
     absent on the phone, and every desktop test passes because from the
     checkout the file is right there. Three branches did exactly that in one
     is read back, and every local script and stylesheet it names must be a
     file in www. Same bargain as scripts/test-packaging.js, one layer down. */
  const built = fs.readFileSync(path.join(www, "index.html"), "utf8");
  const missing = [];
  for (const m of built.matchAll(/<(?:script\b[^>]*\ssrc|link\b[^>]*\shref)="([^"]+)"/g)) {
    const ref = m[1].split("?")[0];
    if (/^(https?:)?\/\//.test(ref) || ref.startsWith("data:") || !/\.(m?js|css)$/.test(ref)) continue;
    if (!fs.existsSync(path.join(www, ref))) missing.push(ref);
  }
  if (missing.length) {
    throw new Error(`index.html loads ${missing.join(", ")} but nothing copies ${missing.length === 1 ? "it" : "them"} into www. ` +
      "Add each to COPY (and BUSTED) in mobile/scripts/build-www.js, or strip the tag in buildIndex().");
  }

  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p); else files.push(p);
    }
  })(www);
  const bytes = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  console.log(`Wrote mobile/www — ${files.length} files, ${(bytes / 1024).toFixed(0)} KB`);
}

main();
