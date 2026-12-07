# Crowe Logic Mycology: Mac App Store submission

Prepared 2026-12-07. App Store Connect record: **Crowe Logic Mycology**, Apple ID `6787277835`, bundle ID `com.crowelogic.mycology` (shared with the iOS record, so iPhone and Mac are one listing).

## Where things stand

- Build `CroweLogic-mycology-mas-0.24.15.pkg` was uploaded on 2026-09-24 (delivery `57b3adf7-d38b-4100-98e3-23472970f4b8`). **Do not submit that build.** It shows an Upgrade button and opens Stripe checkout and the billing portal in the browser, which Apple rejects on the Mac App Store (guideline 3.1.1: digital plans must use in-app purchase).
- Commit `43ffba1` on `feat/mycology-mas` removes every purchase path from the store build only (`process.mas`). Direct-download builds still sell as before.
- The record has only an iOS platform, whose 1.0 was rejected. A macOS platform has to be added before any Mac build can be attached.

## 1. Rebuild and upload (on the Mac that holds the signing identity)

The new upload needs a build number above the one already used (0.24.15).

```bash
git checkout feat/mycology-mas && git pull
```

```bash
npm ci
```

```bash
CROWE_MAS_PROFILE=/path/to/CroweLogicMycology_MAS.provisionprofile npx electron-builder --config electron-builder.mycology.mas.js --mac mas -c.buildVersion=0.24.15.1
```

```bash
xcrun altool --upload-package release-mas/CroweLogic-mycology-mas-0.24.15.pkg -t macos --apple-id 6787277835 --apiKey YOUR_KEY_ID --apiIssuer YOUR_ISSUER_ID
```

Before uploading, open the built app once and confirm there is no **Upgrade** button beside the account badge and no **Manage billing** button anywhere.

## 2. App Store Connect

1. Apps > Crowe Logic Mycology > the **+** next to the platform list > **macOS**. Version `0.24.15`.
2. Wait for the new build to finish processing (email from Apple), then attach it under **Build**.
3. Fill in the fields below, the App Privacy answers, and the review notes.
4. **Add for Review**, then **Submit**.

## 3. Listing text (draft, edit freely)

- **Name:** Crowe Logic Mycology
- **Subtitle (30 max):** Farm records for mushroom growers
- **Category:** Productivity (secondary: Business)
- **Support URL:** https://crowelogic.com/support
- **Privacy Policy URL:** https://mycology.crowelogic.com/privacy (confirm it covers the Mac app; `docs/legal/PRIVACY.md` is still marked Draft)
- **Copyright:** 2026 Crowe Logic, Inc.
- **Keywords (100 max):** mushroom,mycology,grow log,harvest,lot,traceability,food safety,sanitation,SOP,farm,recall
- **Promotional text:** Harvest lots, shipments, recall traces and daily sanitation logs for mushroom farms, kept on your Mac.
- **Description:**

  Crowe Logic Mycology is a farm workspace built by a commercial mushroom grower for the records a food-safety program depends on.

  Record harvest lots with exact weights and automatic lot codes. Ship lots to customers, and the app refuses to ship more than a lot has left. Pick any lot to see every shipment and customer it reached, ready to print for a recall.

  Keep a daily log of room conditions and cleaning. Anything out of spec stays open until you record the corrective action. Draft your food-safety plan and SOPs, review and approve them, and every approved version stays locked while new revisions supersede it.

  Every change is kept in an audit trail. Back up and restore your records whenever you like.

  Includes the grow notebook and the Crowe Logic cultivation assistant.

  Crowe Logic Mycology helps you keep records. It does not certify regulatory compliance.

- **Screenshots:** at least one at 2880 x 1800 (or 2560 x 1600, 1440 x 900, 1280 x 800). Use the Mycology build itself: Farm workspace with lots, a lot's recall trace, the daily log with an open deviation, an SOP approval.

## 4. App Privacy answers (verify against the build before submitting)

- **Contact info: email address.** Used for sign-in (Crowe ID). Linked to the user. Not used for tracking.
- **User content.** Messages sent to the assistant go to Crowe Logic's model gateway. Linked to the user. Not used for tracking.
- **Diagnostics: crash data and performance data.** Can be turned off in Settings > Privacy. Not linked to the user. Not used for tracking.
- Farm records, the grow notebook and backups stay on the Mac and are not collected.

**Gap to close before submitting:** guideline 5.1.2(i) requires telling users, and getting their permission, before personal data is shared with a third-party AI service. The iPhone app shows such a notice (`mobile/src/data-notice.js`); the desktop renderer has none as of `43ffba1`. The Mac build needs the same notice before the first assistant message, or the assistant hidden in the store build.

## 5. Notes for the reviewer (paste into App Review Information)

> Crowe Logic Mycology is a record-keeping app for mushroom farms. The Farm workspace (lots, shipments, recall trace, daily logs, SOP approval, audit trail) works without signing in, and all farm records are stored locally on the Mac.
>
> Signing in (Crowe ID) is needed only for the cultivation assistant. Demo account: [EMAIL] / [PASSWORD]. Sign-in opens the system browser and returns to the app through a listener on 127.0.0.1, which is why the app has the network server entitlement.
>
> The microphone is used only while the user dictates a message. The app has no in-app purchases and no links to purchase anything. Existing paid accounts can use their plan through sign-in.
>
> To try the main flow: open Farm, record two harvest lots, add a customer, record a shipment, then open a lot to see its recall trace.

Create the demo account before submitting, and give it the access a paying grower would have, so the reviewer sees the full app.

## 6. Likely review questions

- **No purchase path, but paid features exist:** allowed under guideline 3.1.3(b) (multiplatform services) as long as the app neither sells nor links to buying. The build from step 1 meets that.
- **Built with Electron:** fine, provided the app is sandboxed (it is) and does not download or run new code (the store build has self-update off and no terminal).
- **Export compliance:** `ITSAppUsesNonExemptEncryption` is already `false` in the build.
