# FB Group Member Manager (v2.0.0 — All-in-One Chrome Extension)

A single unified, reusable, shareable Chrome Extension (Manifest V3) that combines **both** Member Cleaner (Remove) and Member Banner (Ban) into one plugin — working on **any** Facebook group where you are an admin, with **built-in Telegram bot remote control** (zero Python/terminal needed).

## Features
- **Works on Any Facebook Group**
  - Auto-detects the current group on `/groups/<group>/people/` or `/groups/<group>/members/`.
  - **Skip Names**, **recently processed tracking (10 min)**, and **GraphQL templates (24h)** are all scoped **per group**.
  - Set Facebook's language to **English** so labels (`Ban from group`, `Remove member`, `Next`, `Confirm`) match reliably.
- **4 Modes in One Panel**
  1. **3-dot → Ban from group (Default):** Single clean click on the row 3-dot button, supports **1-step & 2-step (`Next` → `Confirm`/`Ban`)** dialogs, optional checkboxes (*Delete recent activity*, *Ban future profiles*), serial batching with hard refresh every `N` actions.
  2. **3-dot → Remove member:** Same fast 3-dot flow for Remove (when shown by Facebook), rejects `"You're banning"` dialogs, verifies optional checkboxes stay unchecked.
  3. **Hovercard → Remove member:** Triggers profile hovercard (tries both name & profile photo link) → `...` → `Remove member`, handles 1-step & 2-step dialogs, auto-recovers from Facebook's post-removal URL redirect.
  4. **Direct GraphQL (Silent — No Popup/Reload):** Replays Facebook's live member mutation directly via `XMLHttpRequest` + incremental JSON parsing, captures exact headers (`X-ASBD-ID`, `X-FB-LSD`), visually dims completed rows, and stops immediately on any error.
- **Built-in Telegram Remote Control (No Python Required)**
  - Expand **Telegram Remote** in the panel → enable it → paste your `@BotFather` **Bot Token** → send `/start` to your bot → click **Detect ID** → click **Test Msg**.
  - Send **`/menu`** from your phone for inline buttons: `/status`, `/test`, `/run 20`, `/run 50`, `/mode <ban|remove|hovercard|graphql>`, `/setrefresh <N>`, `/setdelay <min> <max>`, `/pause`, `/resume`, `/stop`, `/reload`.
  - Also supports optional **Local Python Bridge** mode if you prefer running your own local server.
- **Safety Safeguards**
  - Automatically skips Admins/Moderators and your per-group **Skip Names** list.
  - Auto-stops immediately on rate limits, temporary blocks, CAPTCHAs, security checks, GraphQL/HTTP errors, or 3 consecutive failures.
  - Detailed diagnostic logging (`[seen menu: ...]`, `[dialog buttons: ...]`, `readyState/status/bytes/elapsed`).

## Installation (Load Unpacked)
1. Open Chrome and navigate to `chrome://extensions/`.
2. Turn **ON** **Developer mode** (top-right).
3. Disable/remove the older separate `FB Group Member Cleaner` and `FB Group Member Banner` extensions (recommended so only one panel runs on the page).
4. Click **Load unpacked** and select this `fb-group-member-manager` folder.
5. Open **any** Facebook group's **People / Members** list (`/groups/<group-id>/people/`).

## Safe Usage Tips
- Always click **Test 1 Member** first, then click **Reload Page (Verify Count)** to confirm.
- For large groups, run small batches (**20–50 members per session**) with conservative random delays (**8–15s+**) and take breaks between batches.
- **100% Shareable:** No personal group IDs, names, or bot tokens exist in this folder — anyone can install it and plug in their own Telegram bot token inside Chrome.

## Developer & Support — Udvabon Labs
- **Website:** https://udvabonlabs.com/
- **GitHub:** https://github.com/udvabonlabs
- **WhatsApp:** https://api.whatsapp.com/send/?phone=8801629920366&text&type=phone_number&app_absent=0
- **Facebook:** https://www.facebook.com/udvabonlabs
