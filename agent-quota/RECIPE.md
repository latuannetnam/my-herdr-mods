# Agent Quota Hub

A dual-role status bar and popup hub mod (`mods/agent-quota`) that displays remaining quota pills for **Antigravity (`agy`)** and **OpenAI Codex (`codex`)** and a **context window pill** (`Ctx 14% · 84k`) for the focused session. Click the context pill for a **Session Context** breakdown or a quota pill for the tabbed **Quota Hub** (`All | AGY | Codex`) with progress bars, reset countdowns, and account badges.

![Agent Quota Hub](preview.png)

This file is the brief: enough to build Agent Quota Hub from an empty folder. The files next to it are one build of it. If they don't work on your Herdr, or you want it different, build it again from here.

## What you see

- **Status bar (`28px` high, `14px` horizontal padding, `t.chrome` background, `1px` top border in `t.border`, `11.8px` text in `t.muted`):**
  - Left: active machine icon (`server.svg` or `monitor.svg`, `13px`) + machine name (`"This computer"` or remote host), git branch icon (`branch.svg`) + branch name, and agent count (`6px` dot + `"N agents"`, plus `"· M needs you"` in `t.blocked` when any agent is blocked).
  - Right: a horizontal strip of compact pills (`20px` high, `7px` horizontal padding, `6px` gap, `5px` radius, `t.surface` fill, `1px` `t.border` border) followed by the palette shortcut hint (`Ctrl+Shift+P  commands` in `t.dim`):
    - Optional **File Transfer pill** (rendered only when `mods/file-transfer/mod.json` exists in `appHome()`): `6px` dot + `⇅` (`t.dim`) when idle, `⇅ <pct>%` (`t.working`) during active/queued transfers, `⇅ !` (`t.working`) on conflict, or `⇅ Err` (`t.blocked`) on failure. Clicking focuses the active space's existing `file-transfer` Tab if open, or opens the `file-transfer` Overlay Window.
    - Focused Session Context pill when the live agent has an `agy.ctx` or `codex.ctx` reading. A `6px` status dot precedes `Ctx 14% · 84k` or `Ctx Compacted` in `t.done`. Click to open the Session Context popup for that terminal.
    - Antigravity pill: `6px` status dot + `AGY G:93/61% · 3P:100/51%` (showing 5-hour / weekly remaining percentages for Gemini and Claude/GPT groups, collapsing `100/100%` to `100%`).
    - Codex pill: `6px` status dot + `Codex 100/88%` (showing 5-hour / weekly remaining percentages).
- **Session Context popup (`kind: "popup"`, `430px` wide, up to `460px` intrinsic height, `t.popover` background):**
  - Header (`38px` high): colored status dot, `"Session Context"` (`13px` semibold), terminal address badge (`10px`, `t.dim`), and `"✕"` close button (`22×22px`).
  - Usage card (`t.surface`, `8px` radius): active model name + effort/`COMPACTED`/`>200k` badges, conversation title subtitle, `"Auto-Compact Usage"` percentage (matching `agy`'s auto-compaction ceiling, or `"Compacted · updates next turn"` right after bare `/compact`), and a `6px` proportional progress bar.
  - Breakdown card (`t.surface`, `8px` radius) shows active context, input, cache reads and writes, output, and session input/output totals when available. AGY can also show its configured auto-compact ceiling, estimated USD cost, and compaction summary size. During compaction recovery the card shows the known window size and session totals.
- **Quota Hub popup (`kind: "popup"`, `430px` wide, up to `460px` intrinsic height, `t.popover` background, `t.foreground` text):**
  - **Header (`38px` high, `14px` horizontal padding, `1px` bottom border):** `8px` accent dot (`t.accent`), `"Agent Quotas"` (`13px` semibold), `"↻ Refresh"` button (`11px`, `5px` radius, `t.selected`), and `"✕"` close button (`22×22px`).
  - **Tab bar (`34px` high, `12px` horizontal padding, `6px` gap, `1px` bottom border):** segmented pills for `All`, `● AGY`, and `● Codex` (`22px` high, `9px` horizontal padding, `5px` radius, `11px` text, `t.selected` when active).
  - **Scrollable body (`max_h: 360px`, `12px` padding, `12px` gap):**
    - Per-provider section header: `7px` status dot, provider name (`"Antigravity"`, `"Codex"`, `12px` semibold), metadata badges (`PLUS`, `2 resets`, `LIMIT REACHED` in `10px` semibold bordered pills), and right-aligned `"Updated HH:MM"` timestamp (`10px`, `t.dim`).
    - Quota group cards (`10px` padding, `8px` radius, `t.surface` fill, `1px` `t.border`): group title + model/plan subtitle (`10px`, `t.dim`, right-aligned for short labels or stacked below for long model lists), followed by each rate-limit window (`Five Hour Limit Remaining`, `Weekly Limit Remaining`, sorted `5h` before `weekly`) with remaining `%` (`11px` semibold, colored by level), reset countdown (`· 4h 58m`, `10px`, `t.dim`), and a `6px`-high proportional GPU progress bar (`h_flex` with `.flex_grow(filled)` and `.flex_grow(100 - filled)`), or a dimmed `"Disabled"` row without a bar when `disabled: true`.

## How it behaves

- **Remaining-quota color semantics everywhere:**
  - `> 50%` remaining (`"good"`): green (`t.done`).
  - `20% – 50%` remaining (`"warn"`): amber (`t.working`).
  - `< 20%` remaining or spend/usage limit reached (`"low"`): red (`t.blocked`).
  - While loading with no prior snapshot: amber dot + `"AGY …"` / `"Codex …"`. On error with no prior snapshot: red dot + `"AGY –"` / `"Codex –"`.
- **Used-context color semantics (Session Context pill & popup):**
  - `< 50%` used (`"good"`): green (`t.done`).
  - `50% – 74.9%` used (`"warn"`): amber (`t.working`).
  - `>= 75%` used (`"low"`): red (`t.blocked`).
- **Push-based Session Context & mid-turn quota overlay via `herdr-core` labels (zero extra polling):**
  - Antigravity CLI's `"title"` hook runs `node "<path>/herdr-ctx.mjs"` on state changes, piping live session JSON (including `context_window`, `quota`, and `plan_tier`) to `stdin`.
  - `herdr-ctx.mjs` extracts compact context metrics plus optional `ceil` (from `AGY_CLI_AUTO_COMPACT_OVERRIDE`), `tier`, and `q` (with a change-only `qts` timestamp), tails up to 128 KB of `transcript_path` (or `~/.gemini/antigravity-cli/brain/<cid>/.system_generated/logs/transcript.jsonl`) to detect when the conversation ends on a `CHECKPOINT` before any subsequent `PLANNER_RESPONSE` (marking `compacted: true` + `summaryTok` and suppressing stale pre-compaction `pct`/`used`/`in`/`cache`/`out`/`over200k`), compares against a per-terminal cache file in `os.tmpdir()` (`herdr-agy-ctx-<id>.json`), and runs `hc label <HC_TERMINAL_ID> agy.ctx=<json>` only when changed, while printing a clean plain-text terminal title to `stdout`.
  - `herdr-app` pushes `terminals()` label updates reactively. `resolveFocusedContext` resolves `focused().shown ?? focused().terminal` on local and remote hosts and checks that the terminal still runs the associated agent. `applyLiveAgyUpdates` overlays fresher local `agy.ctx` quota and tier updates onto the Antigravity snapshot between 3-minute polls.
  - The Codex bridge uses the hook's exact session ID and transcript path and publishes `codex.ctx` on `HC_TERMINAL_ID`. The popup displays used tokens as a percentage of the reported model window, with the latest usage separate from cumulative session totals. Cached input is included in Codex input.
  - `SessionStart` clears the reading on startup or `/clear` and reloads usage on resume. A new chat shows no pill until it reports usage. `Ctrl+L` only clears the screen. `PostCompact` shows `Ctx Compacted` for either compaction trigger until a fresh reading appears beyond the recorded transcript offset. `SessionEnd` clears the current session. A popup stays attached to its original terminal and shows unavailable if that terminal loses its reading.
- **Parallel zero-token polling:**
  - Status bar instance polls all registered providers concurrently (`Promise.allSettled`) on startup and every `180,000ms` (3 minutes), storing normalized state in `shared("agent.quotas")`.
  - If a refresh fails after a valid snapshot was already fetched, `mergeProviderResult` keeps the previous `snapshot` on screen while recording `status: "error"` and showing a subtle warning line in the popup.
- **Optional File Transfer integration:** `init()` and `shared("file-transfer.status")` changes call `checkFileTransferInstalled(appHome(), readTextFile)` to check whether `mods/file-transfer/mod.json` is present on disk (ignoring stale `shared("file-transfer.status")` data when absent). Clicking the pill runs `tab.select` for an active-space `file-transfer` Tab or `openOverlay({ mod: "file-transfer", kind: "window", key: "file-transfer", width: 0.86, height: 0.84 })`.
- **Targeted popup navigation:**
  - Clicking the `AGY` status bar pill opens the popup directly on the `AGY` tab (`props: { tab: "agy" }`); clicking the `Codex` pill opens it on the `Codex` tab (`props: { tab: "codex" }`).
  - Clicking `All`, `AGY`, or `Codex` inside the popup switches tabs immediately. Clicking `↻ Refresh` refreshes all providers on `All` or only the selected provider on a provider tab. Pressing `Escape` or clicking `✕` closes the popup.

## Built from

- **One self-opening mod**, `mods/agent-quota/`, with `mod.json` (`{ "place": "none", "overlay": { "kind": "popup", "width": 430, "height": 460 } }`), `main.js`, `helpers.js`, `helpers.test.js`, `herdr-ctx.mjs` (AGY title hook), `herdr-codex-ctx.mjs` (Codex lifecycle hooks), and `providers/` (`index.js`, `agy.js`, `codex.js`).
- **Dual-role rendering in `main.js`:** Checks `Boolean(props()?.overlay)` (and `props()?.view === "context"` for the Session Context popup). When false, renders the status bar block (`"id": "status"` in the layout); when true, renders the requested popup overlay. Putting all roles in one mod avoids cross-mod relative imports rejected by Herdr's per-mod directory sandbox.
- **Provider 1 — Antigravity (`providers/agy.js`):**
  - Runs `exec("node", ["-e", AGY_USAGE_SCRIPT], { timeout: 15000 })`, which spawns `agy usage --json` (`0` tokens, `num_turns: 0`, added in `agy` v1.5.22 — immune to `disableSlashCommands: true`) via `spawnSync` with `env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }` and `windowsHide: true`, automatically falling back to `agy -p /usage --output-format json` only on older `agy` builds that reject the `usage` subcommand.
  - Parses `command.data.groups` (`remaining_fraction` `0..1`, `disabled` buckets, optional `plan_tier` / `remaining_credits`), sorts `5h` before `weekly`, normalizes `"1970-01-01T00:00:00Z"` epoch-0 reset timestamps to `null`, and surfaces `stdout`/`stderr` failure messages cleanly via `formatExecError`.
- **Provider 2 — OpenAI Codex (`providers/codex.js`):**
  - Runs `exec("node", ["-e", CODEX_RPC_SCRIPT], { timeout: 15000 })`, which spawns `codex app-server` (`cmd.exe /d /s /c "codex app-server"` on Windows with `windowsHide: true`, `sh -lc "codex app-server"` on POSIX), sends JSON-RPC `initialize` (`id: 1`) followed by `initialized` and `account/rateLimits/read` (`id: 2`), flushes the `id: 2` JSON response to stdout, closes stdin, and terminates the child (using `taskkill /PID <pid> /T /F` on Windows if the 12-second safety timeout fires).
  - Converts Codex's `usedPercent` (`0..100` used) to **remaining** fraction `(100 - usedPercent) / 100`, converts Unix-second `resetsAt` to ISO 8601 UTC strings, sorts the `"codex"` limit first, and extracts `planType` (`PLUS`, `PRO`), `rateLimitResetCredits.availableCount` (`2 resets`), credit balances, and `LIMIT REACHED` badges.
- **Adding future harnesses (Claude Code, OpenCode, etc.):** Create `mods/agent-quota/providers/<id>.js` exporting `{ id, name, shortLabel, fetchRaw, parse }` and append it to `PROVIDERS` in `providers/index.js`.

### Codex Session Context setup

The `Ctx` pill shows token usage for the focused chat. The Codex quota pill polls account limits independently. Set up the hooks on each host where Codex runs, including WSL or SSH hosts.

1. In a Herdr terminal on that host, check that `node --version` and `hc --version` work. The bridge uses the terminal's `HC_TERMINAL_ID` to publish `codex.ctx`. Check that `herdr-codex-ctx.mjs` is installed under `$HERDR_APP_HOME/mods/agent-quota/` (default `~/.config/herdr-app/mods/agent-quota/`). Copy the helper there if needed.
2. Open `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`). For a new file, use the JSON below. For an existing file, append the matching group to each event's array, preserving other handlers. Update any existing Herdr context command in place to avoid duplicates.
3. Replace the example helper path in all four commands with its absolute path on that host. On Windows, keep `node` on PATH and use forward slashes. If the helper path contains spaces, use `node \"C:/Users/Your Name/.config/herdr-app/mods/agent-quota/herdr-codex-ctx.mjs\"` inside the JSON string. On macOS or Linux, use the absolute Node executable path if your version manager omits Node from the hook's PATH.

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "node C:/Users/you/.config/herdr-app/mods/agent-quota/herdr-codex-ctx.mjs", "timeout": 5 }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node C:/Users/you/.config/herdr-app/mods/agent-quota/herdr-codex-ctx.mjs", "timeout": 5 }] }],
    "PostCompact": [{ "hooks": [{ "type": "command", "command": "node C:/Users/you/.config/herdr-app/mods/agent-quota/herdr-codex-ctx.mjs", "timeout": 5 }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "node C:/Users/you/.config/herdr-app/mods/agent-quota/herdr-codex-ctx.mjs", "timeout": 5 }] }]
  }
}
```

**Launch and trust.** Start Codex with Herdr's built-in Codex launcher or run `codex --no-daemon` in each shell tab. To keep an existing chat, exit Codex in that tab and run `codex --no-daemon resume <session-id>` with the chat's actual ID. Open `/hooks`, review all four `herdr-codex-ctx.mjs` entries, and trust them. Codex skips new or changed hooks until you [review and trust their definitions](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks). Repeat this after editing a command.

**Verify two tabs.** Send a prompt in each chat and wait for both replies to finish. A new chat needs its first transcript usage record before the pill appears. Switch tabs and open each `Ctx` pill. Send a follow-up in one tab and check that only its reading updates. On Codex versions supporting `PostModelRequest`, you can optionally add and trust the same command for that event to show usage written during long turns.

**Troubleshooting**

- **Hook exited with code 1 on Windows.** PowerShell treats a leading quoted executable path such as `"C:/Program Files/nodejs/node.exe"` as a string. Use the `node` command shown above and review the updated entries in `/hooks`.
- **New tab blank, older tab updates (open issue).** Plain `codex` can share a daemon that reuses the first terminal's `HC_TERMINAL_ID`. A trusted hook can then publish the right token count to the wrong tab. From a separate shell, use `hc ls` to identify both terminals and compare `labels["codex.ctx"].cid` (the session ID inside the JSON label) in `hc get <terminal-id>` for each. Relaunch affected sessions with `--no-daemon` as described above and repeat the two-tab check.

### Antigravity Session Context Helper Setup (Windows & Linux)

To stream the focused `agy` session's context window into the status bar, install `herdr-ctx.mjs` and wire it into `agy`'s `"title"` hook on every host (local and remote SSH machines) where you run `agy`:

#### Windows

1. Copy the helper script to your Antigravity CLI config folder:

   ```powershell
   Copy-Item -Force .\mods\agent-quota\herdr-ctx.mjs "$HOME\.gemini\antigravity-cli\herdr-ctx.mjs"
   ```

2. Add `"title"` to `%USERPROFILE%\.gemini\antigravity-cli\settings.json` using an **unquoted** absolute path:

   ```json
   {
     "title": {
       "type": "command",
       "command": "node C:\\Users\\<user>\\.gemini\\antigravity-cli\\herdr-ctx.mjs",
       "enabled": true
     }
   }
   ```

   - Do **not** wrap the script path in inner double quotes (`node "C:\..."`)—`agy` executes the command via `cmd /c` with Go escaping, turning inner `"` into literal `\"` and failing with `MODULE_NOT_FOUND`.
   - Do **not** use `node ~/.gemini/...`—`agy` only expands a **leading** `~`, and neither `cmd /c` nor `node` expands `~`.
   - If your `%USERPROFILE%` path contains spaces, create `%USERPROFILE%\.gemini\antigravity-cli\herdr-ctx.cmd` containing `@node "%~dp0herdr-ctx.mjs"` and set `"command": "~/.gemini/antigravity-cli/herdr-ctx.cmd"` (leading `~` is expanded by `agy`).

3. Smoke-test via `cmd /c` (with `HC_TERMINAL_ID` cleared so no live label is overwritten):

   ```powershell
   $env:HC_TERMINAL_ID = ""; '{"product":"antigravity","conversation_title":"Startup Check","context_window":null}' | cmd /c "node $HOME\.gemini\antigravity-cli\herdr-ctx.mjs"
   ```

#### Linux (local & remote SSH hosts)

1. Copy `herdr-ctx.mjs` with LF (`\n`) line endings to `~/.gemini/antigravity-cli/herdr-ctx.mjs` (or push from a Windows host to a remote Herdr machine via `hc file write`):

   ```powershell
   # From Windows to a remote Linux Herdr host:
   ([IO.File]::ReadAllText(".\mods\agent-quota\herdr-ctx.mjs") -replace "`r`n", "`n").TrimEnd("`n") |
     hc file write --on <machine> /home/<user>/.gemini/antigravity-cli/herdr-ctx.mjs
   ```

2. Check whether `node` and `hc` are on `/bin/sh`'s default `PATH` (because `agy` executes `"title"` with `/bin/sh -c`, not an interactive login shell, so `~/.bashrc` / `~/.zshrc` `nvm` initialization is **not** loaded):

   ```sh
   sh -c 'command -v node; command -v hc'
   ```

   - **System `node` on `/bin/sh` `PATH`:**

     ```json
     {
       "title": {
         "type": "command",
         "command": "node /home/<user>/.gemini/antigravity-cli/herdr-ctx.mjs",
         "enabled": true
       }
     }
     ```

   - **`nvm` / `fnm` / `volta` / `mise` `node` (not on `/bin/sh` `PATH`):** point `"command"` directly at the resolved `node` binary, for example:

     ```json
     {
       "title": {
         "type": "command",
         "command": "/home/<user>/.nvm/versions/node/v22.x.x/bin/node /home/<user>/.gemini/antigravity-cli/herdr-ctx.mjs",
         "enabled": true
       }
     }
     ```

3. Smoke-test under `/bin/sh -c`:

   ```sh
   printf '%s\n' '{"product":"antigravity","conversation_title":"Remote Check","context_window":null}' | \
     HC_TERMINAL_ID="" sh -c '/home/<user>/.nvm/versions/node/v22.x.x/bin/node /home/<user>/.gemini/antigravity-cli/herdr-ctx.mjs'
   ```

Start a new (or restart an existing) `agy` session on that host so `agy` loads the updated `"title"` setting.

## Watch out

- Never use `.size_full()` on the popup root or `.flex_1().min_h(0)` on the popup body inside a `kind: "popup"` overlay—Herdr sizes popups to their content's intrinsic height, so flex-1 children collapse to `0px`. Use `.w_full()` on the root, `.max_h(360).overflow_y_scrollbar()` on the body, and `.flex_none()` on every header item and card.
- Herdr draws the outer border and shadow on `kind: "popup"` overlays; do not put `.border_1()` on the popup root or it will draw a double border.
- Codex reports `usedPercent` (used), whereas Antigravity reports `remaining_fraction` (remaining). Always normalize to remaining quota so `100%` means full quota available across every provider.
- Herdr's `exec(cmd, args, opts)` accepts `{ cwd, on, timeout }` and does not pass custom `env` overrides. Wrap `agy usage --json` (and its `-p /usage` fallback) in `node -e` (`spawnSync` with `AGY_CLI_DISABLE_AUTO_UPDATE: 'true'` and `windowsHide: true`); otherwise, on Windows 11, `agy` spawns a `DETACHED_PROCESS` `--bg-updater` every 15 minutes whose child `agy --version` lacks `CREATE_NO_WINDOW` and briefly flashes a visible Windows Terminal window.
- Guard `init()` with `checking()` from `"herdr"` so `herdr-app check` skips spawning background `agy`/`codex` processes and polling timers.
- Disclose to the user before installing that this mod runs `node -e ...` (`agy usage --json` and `codex app-server`) every 3 minutes via `exec()`, and that `herdr-ctx.mjs` invokes `hc label` on `agy` state changes when `"title"` is configured.
- The optional Codex hook reads up to 256 KiB from the named JSONL transcript, caches numeric readings and lifecycle state in the host's temp directory, and invokes `hc label` with a 1.5-second timeout. It publishes token counters, the model, and session ID. The transcript format can change across Codex releases. The pill is unavailable before the first usable reading or for sessions without a transcript. In Codex 0.177.4, `/clear` can leave the previous reading visible while the new chat is blank. The first prompt dispatches the new session's hook and clears the previous reading before new usage arrives.
- On Windows, `agy` runs `"title"` commands via `cmd /c` with Go escaping (so avoid inner double quotes and non-leading `~` paths). On Linux, `agy` runs `"title"` via `/bin/sh -c` without sourcing shell profiles, so version-managed `node` installs (`nvm`, `fnm`, `mise`, `volta`) must use the full path to the `node` binary as shown in **Session Context Helper Setup** above.

## Done when

- `node --test mods/agent-quota/helpers.test.js` passes, including Codex transcript parsing, partial writes, focus, clear, resume, compaction, and stale-session handling.
- `herdr-app check mods/agent-quota` exits `0`.
- Wiring `agent-quota` into the cloned layout's status block renders both quota pills and the focused session's context pill, with zero errors in `herdr-app status`. Open the popup, switch between two sessions in the same directory, and check that each keeps its own reading. In Codex, run `/compact`, send another prompt, then run `/clear` and confirm the fresh chat's reading starts independently. Use `herdr-app shot` to inspect the popup and status bar.
- Clicking the `Ctx` pill or either quota pill opens its popup cleanly, and `Escape` or `✕` closes it cleanly.
