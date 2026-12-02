#!/usr/bin/env bash
# Capture honest first-run screenshots of the phone app in the iOS Simulator.
#
# Invoked by the `ios-screenshots` Codemagic workflow after the app has been
# built for the simulator (see the "Build for iOS Simulator" step there, which
# leaves the .app under build/simulator). Run from the repository root:
#
#   bash mobile/scripts/capture-screenshots.sh
#
# What this captures is exactly what a brand-new user sees: a fresh simulator
# device, a fresh install, no pairing, no sign-in, no seeded state. simctl can
# launch an app but cannot tap, so the run covers the screens reachable with
# zero interaction:
#
#   00-launch.png     a few seconds after launch (splash or early home,
#                     whichever the boot has reached — labelled by timing,
#                     never staged)
#   01-home.png       the settled first screen: Home, unpaired ("Not paired",
#                     the Pair computer call to action, chat)
#   02-home-dark.png  the same screen with the simulator in dark appearance
#
# What it deliberately does NOT capture: anything behind a tap or a pairing.
# The Agents card, the session ledger, the key store, and the profile screens
# mount only for a live cloud pairing (see mobile/src/agents.js: the card is
# drawn only when the paired machine is the cloud computer), and the terminal
# needs a paired machine too. Faking those states would mean fabricating
# screenshots; an unpaired screen is an honest screenshot, a populated fake
# is not. Capturing the paired surfaces needs a UI-test target or a paired
# test account — neither exists in this repo today.
#
# The only cosmetic touch is the simulator's status bar (9:41, full battery),
# the standard frame chrome Apple itself uses for store screenshots. It does
# not alter any app content.
set -uo pipefail

BUNDLE_ID="${BUNDLE_ID:-com.crowelogic.mobile}"
DERIVED="${DERIVED_DATA:-build/simulator}"
OUT_DIR="${SCREENSHOT_DIR:-screenshots}"

die() { echo "capture-screenshots: $*" >&2; exit 1; }
note() { echo "capture-screenshots: $*"; }

# --- Locate the built .app ---------------------------------------------------
APP_PATH="$(find "$DERIVED/Build/Products" -maxdepth 2 -name 'App.app' -path '*iphonesimulator*' 2>/dev/null | head -n 1)"
[ -n "$APP_PATH" ] || APP_PATH="$(find "$DERIVED/Build/Products" -maxdepth 2 -name '*.app' -path '*iphonesimulator*' 2>/dev/null | head -n 1)"
[ -n "$APP_PATH" ] || die "no simulator .app found under $DERIVED/Build/Products — run the simulator build first"
note "app: $APP_PATH"

# --- Pick the newest iPhone device type and the newest iOS runtime -----------
pick_type() {
  xcrun simctl list devicetypes \
    | grep -E "$1" \
    | tail -n 1 \
    | sed -E 's/.*\((com\.apple\.CoreSimulator\.SimDeviceType\.[^)]*)\).*/\1/'
}
DEVICE_TYPE="$(pick_type 'iPhone [0-9]+ Pro Max')"
[ -n "$DEVICE_TYPE" ] || DEVICE_TYPE="$(pick_type 'iPhone [0-9]+ Pro')"
[ -n "$DEVICE_TYPE" ] || DEVICE_TYPE="$(pick_type 'iPhone [0-9]+')"
[ -n "$DEVICE_TYPE" ] || die "no iPhone simulator device type available in this Xcode"

RUNTIME="$(xcrun simctl list runtimes \
  | grep -E 'iOS [0-9]+' \
  | tail -n 1 \
  | sed -E 's/.*(com\.apple\.CoreSimulator\.SimRuntime\.iOS[^ ]*).*/\1/')"
[ -n "$RUNTIME" ] || die "no iOS simulator runtime available in this Xcode"
note "device type: $DEVICE_TYPE"
note "runtime: $RUNTIME"

# --- Create and boot a fresh device ------------------------------------------
UDID="$(xcrun simctl create "CroweShots-$$" "$DEVICE_TYPE" "$RUNTIME")" \
  || die "simctl create failed"
note "device: $UDID"
cleanup() {
  xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true
  xcrun simctl delete "$UDID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

xcrun simctl boot "$UDID" || die "simctl boot failed"
xcrun simctl bootstatus "$UDID" -b || die "simulator did not finish booting"

# --- Install, pre-grant the prompts simctl can answer, tidy the frame -------
xcrun simctl install "$UDID" "$APP_PATH" || die "simctl install failed"
# Defensive: if the app asks for one of these at first launch, the grant means
# the home screenshot is the app, not a system prompt. Services simctl cannot
# pre-grant (local network, notifications) are left alone — if such a prompt
# appears, the capture honestly shows it.
for svc in photos photos-add media-library microphone location calendar reminders contacts; do
  xcrun simctl privacy "$UDID" grant "$svc" "$BUNDLE_ID" >/dev/null 2>&1 || true
done
# Frame chrome only: the clock and battery in the status bar, nothing in-app.
xcrun simctl status_bar "$UDID" override \
  --time "9:41" --batteryLevel 100 --cellularBars 4 --wifiBars 3 >/dev/null 2>&1 || true

mkdir -p "$OUT_DIR"
{
  echo "device_type=$DEVICE_TYPE"
  echo "runtime=$RUNTIME"
  echo "udid=$UDID"
  echo "bundle_id=$BUNDLE_ID"
  echo "app_path=$APP_PATH"
  echo "captured=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT_DIR/device.txt"

shot() {
  if xcrun simctl io "$UDID" screenshot "$OUT_DIR/$1"; then
    note "captured $1"
  else
    note "WARNING: screenshot $1 failed"
  fi
}

# --- Launch and capture -------------------------------------------------------
xcrun simctl launch "$UDID" "$BUNDLE_ID" || die "simctl launch failed"
sleep 3
shot "00-launch.png"
sleep 12
shot "01-home.png"
xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1 || true
sleep 3
shot "02-home-dark.png"
xcrun simctl ui "$UDID" appearance light >/dev/null 2>&1 || true

ls -la "$OUT_DIR"
[ -f "$OUT_DIR/01-home.png" ] || die "the settled home screenshot (01-home.png) was not captured"
note "done"
