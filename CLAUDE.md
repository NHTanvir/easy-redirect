# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Easy Redirect is an unpacked Chrome extension (Manifest V3) that redirects user-configured "blocked" websites to a chosen URL. No build step, no package manager, no test suite — the files at the repo root are the shipped extension.

## Loading / running the extension

Easy Redirect and Roadmap Coach are **force-installed** by Chrome policy (since 2026-11-26), so they can't be disabled or removed. See "Install (both extensions)" below.

1. After editing any file: `sudo bash ~/.config/focus-extensions/repack.sh`, then `chrome://extensions` → **Update**. **Reload** and **Load unpacked** don't apply any more.
2. Service-worker output: click the **service worker** link on the extension card.

Options-page changes take effect the next time the options tab is opened or refreshed.

## Architecture

Source files; state shared via `chrome.storage.sync`:

| File | Role |
|------|------|
| `options.html` + `options.js` | Full-tab settings UI. Reads/writes storage, sends `updateRules` message after every mutation. Tabs wired by external `tabs.js` (MV3 CSP requires no inline scripts). |
| `background.js` | Service worker. Owns DNR dynamic rules; rebuilds them on `onInstalled`, `onStartup`, `storage.onChanged`, and the `updateRules` message. `chrome.action.onClicked` opens options (no `default_popup`). |
| `themes.js` + `theme.js` | 30 dark themes and the daily-rotating theme engine (options, blocked and countdown pages). |
| `youtube.js` + `ytcheck.html/js` | Allowed YouTube channels (loaded by background.js via `importScripts`). Video URLs go to `ytcheck.html`, which asks the worker for the channel (YouTube oEmbed) before opening or blocking. In-page navigation is checked in `tabs.onUpdated` against the current DNR rules. |
| `manifest.json` | MV3. Permissions: `storage`, `declarativeNetRequest`, `declarativeNetRequestFeedback`, `activeTab`, `alarms`, `notifications`, `<all_urls>`. `options_ui.open_in_tab: true`. |

### DNR rule ID formula

```
dnrId = (sourceIndex + 1) * 100 + typeOffset + variantOffset
```

Type offsets — **must stay stable** (DNR persists IDs across restarts):

| Type | Offset | Variants |
|------|--------|----------|
| `domain` | 0 | 0–3 (`*://*.d/*`, `*://d/*`, `*://d`, `*://www.d`) |
| `wildcard` | 10 | 0 (verbatim urlFilter) |
| `path` | 20 | 0–1 (bare, www) |
| `keyword` | 30 | 0 (`*keyword*`) |
| `regex` | 40 | 0 (regexFilter; max 10 active) |
| sub-frame copy | 50 | 0 (domain/wildcard/path only) |
| per-rule exceptions | 90–99 | priority 4 allow rules |

Allowlist catch-all: rule ID 1 (priority 1). Per-rule allow entries: IDs ≥ 2 (priority 2). `alwaysAllowed[]` patterns: priority 3.

Allowed YouTube channels (blocklist mode, only while a rule blocks YouTube videos): channel pages use IDs 51–98 (allow, priority 4) and the video check redirect uses ID 99 (priority 3). Videos that passed the check get session allow rules, cleared when `ytChannels` changes.

Redirect URL precedence: `rule.redirectUrl` > `group.redirectUrl` > global `redirectUrl`.

### Storage shape

**`chrome.storage.sync`** (all keys participate in `persist()` / `restoreFromLocalIfSyncEmpty()`):

```js
{
  redirectUrl: string,           // default 'https://www.google.com'
  rules: Rule[],
  blockedWebsites: string[],     // LEGACY — preserved, not consumed
  extensionEnabled: boolean,     // default true
  mode: 'blocklist'|'allowlist', // default 'blocklist'
  alwaysAllowed: string[],
  ytChannels: string[],          // '@handle' or 'channel/UC…', max 48; adding refused in lockdown / work hours
  schemaVersion: number,         // 2 after migration
  groups: Group[],               // always has Default
  theme: string,                 // id from themes.js (default 'midnight'); rotates daily
  themeDate: string|null,        // local date the theme was chosen
  protection: { mode: 'none'|'pin', hash: string|null, salt: string|null },
  accessCode: { enabled: boolean, length: number },
  uninstallUrl: string,
  disableDelaySecs: number,      // 0–300
  pauseMinutes: number,          // Focus Guard pause length; default 5, 1–30
  dailyPauseBudgetMins: number,  // default 30, 0–120
  workHours: { enabled: boolean, days: number[], startTime: "HH:MM", endTime: "HH:MM" },
  earnedMinsPerSession: number,  // default 5, 1–30   (ranges: FOCUS_NUMBERS in background.js)
  earnedMinsMax: number,         // default 60, 5–240
  pointsPerRedirect: number,     // default 1, 0–10
  pointsPerSession: number,      // default 10, 0–100
  pointsPerPause: number,        // default 15, 0–100 (subtracted)
  reflectMinChars: number,       // default 15, 10–300
  reflectWaitSecs: number,       // default 10, 5–120
  reportDays: 7|14|30,           // default 7
  streakOnBlockedPage: boolean,  // default true
  pomodoroEnabled: boolean,
  pomodoroState: 'off'|'work'|'break',
  pomodoroWorkMinutes: number,   // default 25
  pomodoroBreakMinutes: number,  // default 5
  pomodoroStartedAt: number|null,
  pomodoroSessionsToday: number,
  pomodoroSessionDate: string|null,
  lockdownUntil: number|null,    // ms epoch; null = not active
  lockdownDurationSecs: number,  // default 3600; max 86400
  lockdownScope: 'all'|'groups'|'allowlist-exempt',
  lockdownSource: 'user'|'coach', // who started the running lockdown
  blockedPageEnabled: boolean,
  blockedPageTitle: string,
  blockedMessage: string,
  motivationEnabled: boolean,
  motivationQuotes: string[],
  blockSubresources: boolean,
  notifyOnRedirect: boolean,
  notifyThrottleMs: number,      // default 5000
  profileName: string,
  incognitoMode: 'block'|'allow'
}
```

**`chrome.storage.local`** (device-only):

```js
{
  dailyCounts: { date: "YYYY-MM-DD", counts: { [ruleId]: number } },
  weeklyStats: { weekStart: "YYYY-MM-DD", days: { "YYYY-MM-DD": { total: N, byRule: {} } } },
  temporaryOverrides: { [ruleId]: expiresAt },
  disableCountdownUntil: number,
  "allowedUntil:<ruleId>": number,
  blockedImageDataUrl: string,
  lockAttempts: { count: number, lockedUntil: number },
  sortOrder: string,
  sortDir: 'asc'|'desc',
  focusPause: { startedAt, endsAt, delayMs, reason, kind: 'pause'|'earned' } | null,
  pauseLog: [{ date, startedAt, endedAt, usedMs, reason, kind }],  // local dates, 35 days kept
  focusStats: { since, lastPauseDate, bestStreak, earnedMins },
  focusPoints: number
}
```

**Rule object:**

```js
{
  id: string,                    // crypto.randomUUID()
  pattern: string,
  type: 'domain'|'wildcard'|'path'|'keyword'|'regex',
  enabled: boolean,
  groupId: string,               // 'default' for Default group
  createdAt: number,
  hitCount: number,
  lastHitAt: number|null,
  exceptions: string[],          // per-rule exempt URL patterns
  caseSensitive?: boolean,       // keyword only
  wholeWord?: boolean,           // keyword only
  quota: number|null,            // max redirects/day; null = unlimited
  redirectUrl: string|null
}
```

**Group object:**

```js
{
  id: string,                    // 'default' for Default
  name: string,
  color: string,                 // hex, default '#2196F3'
  enabled: boolean,
  redirectUrl: string|null,
  createdAt: number,
  delaySeconds: number,          // 0 = immediate; >0 = countdown interstitial
  allowWindowSecs: number,       // after countdown, allow-through window
  schedule: {
    days: number[],              // 0–6 (Sun=0)
    startTime: string,           // "HH:MM"
    endTime: string              // "HH:MM"; < startTime wraps midnight
  } | null
}
```

### Focus Guard (pause instead of disable)

There is no permanent off switch. The sidebar toggle and `Ctrl+Shift+Y` go through `requestPause()` / `resumeBlocking()` in background.js:

- `requestPause()` checks lockdown, work hours, the daily budget and a reason of `reflectMinChars`, writes `focusPause` to local **before** setting `extensionEnabled: false`, and schedules the `focusPauseEnd` alarm.
- The `storage.onChanged` guard reverts any `extensionEnabled: false` with no `focusPause` record. Turning back on calls `finishPause()`, which appends to `pauseLog`.
- `reconcilePause()` runs on install/startup and switches back on when a pause expired while Chrome was closed (or a legacy disabled state has no record).
- Kind `'earned'` pauses spend `focusStats.earnedMins` (+`earnedMinsPerSession` per finished Pomodoro work session, capped at `earnedMinsMax`) and skip the budget, streak and work-hours checks.
- Budget, streak and report use **local** dates (`todayLocal()`); `dailyCounts` and `weeklyStats` still use UTC.
- Settings are saved through the `saveFocusSettings` message, which refuses during lockdown or work hours.
- Options UI: the **Focus Guard** tab has one numbered section per feature (1 Auto re-enable … 8 Focus report), each with its own Save button (`.focus-save`, all save the full set).

### Roadmap Coach bridge

`chrome.runtime.onMessageExternal` accepts messages only from `ROADMAP_COACH_IDS` (Roadmap Coach's fixed ID, plus its old unpacked ID during the switch): `getBlockInfo` (sites from enabled domain/path/wildcard rules, on/paused, streak, points, earned minutes) `grantEarnedBreak { mins }` (adds to `focusStats.earnedMins`, capped at `earnedMinsMax`) and `startLockdown { mins }` (`startLockdownFromCoach()`: Roadmap Coach's study-time lockdown; never shortens a longer running lockdown and keeps the user's `lockdownDurationSecs`). Easy Redirect stays the only blocker when both are installed.

### Durability invariant — DO NOT REGRESS

User data must **never** disappear except via Remove or Clear All. `onInstalled` uses `initializeMissingDefaults()` — only fills keys whose value is `undefined`, never overwrites. Every sync write is mirrored to local via `persist()`. `onInstalled`/`onStartup` call `restoreFromLocalIfSyncEmpty()` before setting defaults so a transient empty sync read can't clobber the local backup.

**If you add a new persisted key, add it to `DEFAULTS` in `background.js`.**

### Dual update path

Options-page mutations trigger rule rebuilds twice: explicit `sendMessage({action:'updateRules'})` + `chrome.storage.onChanged`. Redundant but harmless (idempotent clear-then-recreate). Change both or remove one deliberately.

### Schema migration

`runSchemaMigration()` (background.js) runs after `restoreFromLocalIfSyncEmpty()` but before `initializeMissingDefaults()`. Currently: migrates `blockedWebsites[]` → `rules[]` (schemaVersion 1→2); backfills `groupId`, `schedule`, `delaySeconds`, `allowWindowSecs`, `redirectUrl`, `hitCount`, `lastHitAt` on old records. Never deletes `blockedWebsites`.

### Theme system

All themes are dark. `themes.js` (same file as in Roadmap Coach) lists 30 themes; `theme.js` (loaded in `<head>` of options, blocked and countdown pages) turns each into a `:root[data-theme="<id>"]` rule that maps it onto the page's CSS variables (plus `--font`, `--radius`, `--page-bg`, `--card-shadow`, `--on-accent`, and `data-card` / `data-heading` variants). `applyTheme(id)` only sets data attributes — never inline styles.

Daily rotation: the first load of a new local day picks a random theme (never yesterday's), cached as `localStorage.erTheme = { date, id }`. Sidebar ◀ / ▶ (`themeStep`) change today's theme. options.js syncs `theme` + `themeDate`; a theme already chosen today on another device wins. Unknown values (old `'auto'|'light'|'dark'`) are replaced by today's pick.

### PIN / lock screen

`protection` key holds PBKDF2-SHA256 hash+salt (SubtleCrypto, 200k iterations). `checkLock()` in options.js blocks the page until correct passphrase. Rate-limited: 10 failures → 60s backoff. Background gate: `updateRules` message requires `protectionOk: true`.

## Install (both extensions)

**Current setup: force-installed** (since 2026-11-26). Policy `/etc/opt/chrome/policies/managed/focus-extensions.json` (`ExtensionSettings`, `force_installed`, `chattr +i`) points both IDs at a local update server: systemd `focus-extensions-update.service`, `python3 -m http.server 8099` serving `/opt/focus-extensions/web/{update.xml,*.crx}`. Scripts and signing keys are in `~/.config/focus-extensions/`:

| Script | Use |
|--------|-----|
| `repack.sh` (sudo) | Backs up, packs both from `~/Desktop/*`, bumps the version above the published one, publishes. Then `chrome://extensions` → **Update**. |
| `restore-backup.sh [dir]` | Chrome closed. Restores Local/Sync Extension Settings + IndexedDB (default: `last-backup`). |
| `uninstall.sh` (sudo) | Chrome closed. Backs up, removes policy + server. Chrome then deletes both extensions **and their data**. |
| `force-install.sh` (sudo) | Chrome closed. First-time setup. |

Never **Load unpacked** either extension while force-install is active (same ID → one replaces the other → data deleted). Chrome can't force "Allow in Incognito" or "Allow access to file URLs" (Roadmap Coach needs the latter); those are toggled by hand.

Their IDs are fixed by the public `key` in each `manifest.json`: Easy Redirect `mmojifignfdbfkcacbcfbflnkfdcgood`, Roadmap Coach `ndhomdedcmiobobjnaeeiffflebkbiif`. The bridge between them, and the `.crx` signing keys, rely on these IDs, so keep the `key`.

## Force-install: data safety

These rules apply while force-install is active. They exist because the previous force-install setup made Chrome drop both extensions, **with all their data**, during updates.

**Why data gets lost:** Chrome owns a force-installed copy. It uninstalls the extension, and uninstalling **deletes its stored data**, whenever the extension leaves the policy list, Chrome can't fetch it from the update server, or the force-installed copy and an unpacked copy with the same ID replace each other.

**1. Back up before every risky step.** That means any policy change, any deploy or update, and any switch between unpacked and force-installed. Close Chrome completely first, then run:

```bash
B=~/focus-extensions-backup-$(date +%Y%m%d-%H%M%S); P=~/.config/google-chrome/Default
for s in "Local Extension Settings" "Sync Extension Settings"; do
  for id in ndhomdedcmiobobjnaeeiffflebkbiif mmojifignfdbfkcacbcfbflnkfdcgood; do
    [ -d "$P/$s/$id" ] && mkdir -p "$B/$s" && cp -a "$P/$s/$id" "$B/$s/"
  done
done
du -sh "$B"/*/*   # must list both IDs and not be empty — otherwise stop
```

Keep every backup folder; never delete one without the user's say-so. Tell the user the folder's path.

**2. An update must never remove anything:**
- Keep the same manifest `key`, so the ID doesn't change. The version must always go up.
- The update server must be running and serving the new `.crx` **before** Chrome checks for updates. Check this with `curl` first.
- Never remove or edit the policy entry as part of an update.
- Never have the unpacked and force-installed copies installed at the same time.

**3. Check after every update:** both extensions are still in `chrome://extensions`, and their data is there (Roadmap Coach `days`/`settings`, Easy Redirect rules). If either is missing: close Chrome, copy the backup folders back into `$P/<store>/<id>`, then start Chrome.

**4. Removing force-install** uninstalls both extensions and deletes their data, so back up first (step 1). Afterwards, load them unpacked again and restore the backup with Chrome closed.

## Git / PR workflow

Feature branches: `feature-name` (kebab-case). Commits use the real current date — never backdate commits or rewrite merge-commit dates. Make several small commits per feature rather than one large one.

Author identity: the configured git user (`NHTanvir <naymulhasantanvir10@gmail.com>`). Do not override it.

## Testing

Extension APIs (`chrome.runtime`, `chrome.storage.*`, `chrome.i18n`) are unavailable in `file://` context. Always run them as the installed extension. `blocked.html` and `countdown.html` render blank content when opened from disk.

### Automated browser testing

`chrome-devtools-mcp` starts Chrome with `--disable-extensions` by default, so the extension cannot be loaded into the MCP-managed browser unless the server itself is configured with `--categoryExtensions` (and the `install_extension` tool exposed). When that isn't available, drive a separate Chrome via raw CDP:

```
chrome.exe --remote-debugging-port=9222 \
  --user-data-dir="%TEMP%\er-test-profile" \
  --load-extension="C:\Users\SARK\Desktop\easy-redirect"
```

Then connect to `http://localhost:9222/json` via a Node script (`node:http` + `WebSocket`) and use `Page.captureScreenshot` / `Runtime.evaluate`. Reference scripts: `%TEMP%\cdp_screenshots.mjs`, `%TEMP%\cdp_uicheck3.mjs`. The extension ID is hashed from the unpacked path and stays stable for that profile.
