# AGENTS.md — Herdr Mod Repository Guidelines (`my-herdr-mods`)

This repository contains community mods for [**Herdr**](https://herdr.dev) published to the [Herdr Mod Gallery](https://herdr.dev/gallery/?type=mods) via the `herdr-mod` GitHub topic.

Whenever you build a new mod or improve an existing mod in this repository, **follow these rules and conventions strictly**.

---

## 1. Always Read the Installed Herdr Instructions First

At the start of every task in this repository, **read the installed Herdr `AGENTS.md`** before proceeding. This applies to read-only tasks and documentation changes as well as code changes. Use `$HERDR_APP_HOME` if set (`$env:HERDR_APP_HOME` in PowerShell). Otherwise use `~/.config/herdr-app` (`$HOME\.config\herdr-app` on Windows). Follow the installed guide's instruction to read `AGENTS.local.md` if it exists alongside it.

Locate the Herdr home directory in this order:
- Use `$HERDR_APP_HOME` if set (`$env:HERDR_APP_HOME` in PowerShell), otherwise `~/.config/herdr-app` (`$HOME\.config\herdr-app` on Windows).
- On **WSL2** on the same Windows machine, read from `/mnt/c/Users/<win-user>/.config/herdr-app` if `~/.config/herdr-app` does not have the installed docs.
- On a **remote SSH host** where `herdr-app` is not installed locally, check `~/.config/herdr-app/` for the synced read-only reference copy from local Windows (see Section 6.1). If `AGENTS.md`, `herdr.d.ts`, and `gpui-kit.d.ts` are not present anywhere accessible, **do not guess GPUI or Herdr APIs**—stop and ask the user to sync those reference files from Windows (or delegate reading/verification to a local Windows agent).

Before writing or modifying any GPUI/Herdr code, also read both type definitions from that same directory.

- `herdr.d.ts` describes the installed host APIs, including `spaces`, `panes`, `agents`, `theme`, `exec`, `shared`, `openOverlay`, `props`, and `run`.
- `gpui-kit.d.ts` describes the `gpui-kit` and `gpui-base` element builders and style methods for the installed `gpui-shell` version.

> **Never guess GPUI or Herdr APIs.** There is no DOM, HTML, CSS, Node standard library inside `main.js`, or `setTimeout` (use `cx.timer.every` / `cx.timer.after`). Only methods declared in `gpui-kit.d.ts` and `herdr.d.ts` exist at runtime.

---

## 2. Repository Layout & Herdr Gallery Convention

Each mod lives in its own top-level folder `<mod-name>/` structured like `~/.config/herdr-app` **without** a `layouts/` folder:

```text
my-herdr-mods/
├── AGENTS.md
├── README.md
├── LICENSE
├── <mod-name>/
│   ├── RECIPE.md                # Required 6-section brief to rebuild the mod from scratch
│   ├── preview.png              # Required screenshot captured via `herdr-app shot`
│   ├── keys.json                # Optional shortcut snippet to merge into user's keys.json
│   └── mods/
│       └── <mod-name>/
│           ├── main.js          # Default-exported class extending View (required)
│           ├── mod.json         # Placement & overlay manifest (required)
│           ├── helpers.js       # Pure logic / parsers (no "herdr" / "gpui-kit" imports)
│           ├── helpers.test.js  # Node unit tests (`node --test`)
│           └── *.svg            # Mod-local icons referenced as `mods/<mod-name>/<icon>.svg`
```

### Rules for Gallery Packaging
- **No `layouts/` directory inside mod packages:** A mod is a component added to a user's existing layout. Including a `layouts/` directory causes Herdr's gallery indexer to treat it as a layout instead of a mod.
- **Keep generated files out of git:** `herdr-app check` writes `gpui-kit.d.ts` and `jsconfig.json` into the mod folder for editor type-checking. Always remove or ignore (`gpui-kit.d.ts`, `herdr.d.ts`, `jsconfig.json`, `tsconfig.json`) before committing.
- **Asset paths:** Reference SVG/PNG assets inside a mod as `"mods/<mod-name>/<file>.svg"` (relative to `~/.config/herdr-app`).

---

## 3. Required `RECIPE.md` Format

Every `<mod-name>/RECIPE.md` is an executable specification that another coding agent can use to rebuild the mod from an empty folder. Write it from the real code in this exact section order:

1. `# <Title>` — One paragraph describing what the person sees and gets, followed by `![<Title>](preview.png)`.
2. `## What you see` — Regions top-to-bottom or left-to-right, exact pixel sizes, radius/padding values, theme color tokens (`t.surface`, `t.popover`, `t.done`, `t.working`, `t.blocked`, etc.), and typography.
3. `## How it behaves` — Status states, click/hover/key interactions (`Escape`, tab switching, link classification), polling intervals, and state persistence (`shared()`, `localStorage`).
4. `## Built from` — File list, `mod.json` shape, layout block wiring, `gpui-kit`/`gpui-base` components used, `herdr` APIs called, and external CLI commands executed via `exec()`.
5. `## Watch out` — Edge cases, platform pitfalls (Windows vs. macOS/Linux), sizing traps, and a clear disclosure of any external commands (`exec`, `hc`), network calls, or filesystem reads outside the mod folder.
6. `## Done when` — Concrete verification checks (`node --test`, `herdr-app check`, `herdr-app status`, and interactive behaviors) that prove a build works.

---

## 4. Architecture & GPUI Best Practices

### 4.1 Per-Mod Sandbox & Single-Mod Dual-Role Pattern
- Herdr strictly sandboxes each `mods/<name>/` directory. Relative imports across sibling mods (`import ... from "../other-mod/helpers.js"`) **fail at runtime** with `resolves outside the application directory`.
- When a mod has both a layout block (e.g., status bar or header button) and a popup/dialog overlay, implement **both roles in the same mod** (`mods/<name>/main.js`) and branch on `Boolean(props()?.overlay)`.

### 4.2 Intrinsic Sizing for `kind: "popup"` Overlays
- Herdr sizes `kind: "popup"` overlays to their children's intrinsic height (up to `mod.json`'s `height`).
- **Never** put `.size_full()` on a popup root or `.flex_1().min_h(0)` on a popup body—inside an auto-height popup, flex-1 children collapse to `0px`.
- **Do** use `.w_full()` on the popup root, `.max_h(360).overflow_y_scrollbar()` on the scrollable body, and `.flex_none()` on header items and cards.
- **Do not** add `.border_1()` on the outer popup root; Herdr already draws the popup frame, border, rounded corners, and shadow.
- Center icon buttons (`✕`) using `h_flex().items_center().justify_center()`, not bare `div()`.

### 4.3 Testable Pure Modules (`node --test`)
- Node's built-in test runner (`node --test`) cannot resolve Herdr's virtual `"herdr"` or `"gpui-kit"` modules.
- Keep all data parsing, path normalization, and state merging in pure ES modules (`helpers.js`, `providers/*.js`) and pass host functions like `exec` via dependency injection (`fetchRaw(exec)`).
- Every new feature or bugfix must have unit tests in `helpers.test.js` verified via RED → GREEN TDD.

### 4.4 External Process Hygiene (`exec`)
- Always pass an explicit `{ timeout }` to `exec()`.
- If spawning a helper script or JSON-RPC server (such as `codex app-server`), close `stdin` on completion, wait for `process.stdout.write(..., callback)` to flush before exiting, and kill the process tree (`taskkill /PID <pid> /T /F` on Windows) if an internal timeout fires so no orphaned background processes survive.

---

## 5. Development & Verification Workflow

When modifying a mod `<name>` in a clone of this repository:

### Step 1: Run Unit Tests (TDD)
```powershell
node --test .\<name>\mods\<name>\helpers.test.js
```

### Step 2: Validate GPUI Description with `herdr-app check`
```powershell
herdr-app check .\<name>\mods\<name>
```
*(Always remove the generated `gpui-kit.d.ts` and `jsconfig.json` before `git status` / `git commit`, or rely on `.gitignore`.)*

### Step 3: Live-Test in the Running Herdr Window
Never overwrite Herdr's shipped mods (`files`, `workspace-status`, `tabs`, `pane`, etc.) or shipped layouts (`layouts/main.json`). Instead, sync your mod into `~/.config/herdr-app/mods/<name>` and wire it into a cloned layout (e.g. `layouts/main-md.json`):

```powershell
# Copy updated mod files to the live Herdr config directory
Copy-Item -Recurse -Force ".\<name>\mods\<name>\*" "$HOME\.config\herdr-app\mods\<name>\"

# Verify zero runtime or layout errors
herdr-app status

# Capture a live window screenshot to visually inspect spacing, colors, and overlays
herdr-app shot .\<name>\preview.png
```

### Step 4: Update Docs & Commit
1. Update `<name>/RECIPE.md` and root `README.md` if features, providers, or UI changed.
2. Confirm `git status` contains no generated `.d.ts` or `jsconfig.json` files.
3. Commit and push to `main`.

---

## 6. Remote SSH Development → Local Windows Deployment

`herdr-app` always loads UI mods from the local filesystem of the machine running the desktop window (`$HOME\.config\herdr-app\mods\<name>\` on Windows), never directly over SSH. When developing in a clone on a remote SSH host while running `herdr-app` on local Windows, split the workflow between the remote host (authoring, pure unit tests, git, remote agent hooks) and local Windows (reference docs source, deployment, `herdr-app check`, live testing, screenshots).

### 6.1 Sync Herdr Reference Docs & Types (Windows → Remote SSH)
Run from **local Windows PowerShell** once, and re-run whenever `herdr-app` updates (stored in remote `~/.config/herdr-app/`, outside the git repository):

```powershell
ssh <user>@<remote-host> "mkdir -p ~/.config/herdr-app"
scp "$HOME\.config\herdr-app\AGENTS.md" "$HOME\.config\herdr-app\herdr.d.ts" "$HOME\.config\herdr-app\gpui-kit.d.ts" <user>@<remote-host>:~/.config/herdr-app/
if (Test-Path "$HOME\.config\herdr-app\AGENTS.local.md") {
  scp "$HOME\.config\herdr-app\AGENTS.local.md" <user>@<remote-host>:~/.config/herdr-app/
}
```

### 6.2 Develop & Test on the Remote SSH Host
- Edit `<name>/mods/<name>/...`, `<name>/RECIPE.md`, and unit tests on the remote host.
- Run pure unit tests locally on the remote host:
  ```sh
  node --test ./<name>/mods/<name>/helpers.test.js
  ```
  Keep path and platform helpers cross-platform so tests pass on both Linux/macOS and Windows.
- If the mod includes **remote-side agent/CLI hooks** (for example, `agent-quota`'s `herdr-ctx.mjs` or `herdr-codex-ctx.mjs` pushing `hc label` updates from remote agents), also install/update those hook scripts on the remote host (`~/.config/herdr-app/mods/<name>/`).
- Confirm `git status` contains no generated `.d.ts`, `jsconfig.json`, or `layouts/` files.

### 6.3 Deploy & Verify on Local Windows
Run from **local Windows PowerShell** (or via a coding agent running in a **local Windows tab** of Herdr, which can also pull files from registered `hc machine ls` hosts via `scp`/`ssh`, `hc file read --on <machine>`, or `hc exec --on <machine>`):

```powershell
# 1. Ensure destination folder exists on Windows
New-Item -ItemType Directory -Force "$HOME\.config\herdr-app\mods\<name>" | Out-Null

# 2. Sync mod files from remote SSH host (tar over ssh preserves nested dirs like providers/ cleanly; Herdr hot-reloads in ~1s)
ssh <user>@<remote-host> "tar -C <repo-path>/<name>/mods/<name> -cf - ." | tar -C "$HOME\.config\herdr-app\mods\<name>" -xf -
# Alternative using scp:
# scp -r <user>@<remote-host>:<repo-path>/<name>/mods/<name>/* "$HOME\.config\herdr-app\mods\<name>\"

# 3. Validate GPUI description and live runtime status on Windows
herdr-app check "$HOME\.config\herdr-app\mods\<name>"
herdr-app status

# 4. Capture preview screenshot on Windows and copy it back to the remote repo
herdr-app shot "$env:TEMP\<name>-preview.png"
scp "$env:TEMP\<name>-preview.png" <user>@<remote-host>:<repo-path>/<name>/preview.png
```

- **First-time layout & keybinding setup on Windows:** Never edit shipped `layouts/main.json`; clone a layout first (`herdr-app do layout.clone '{"name":"main","as":"my-layout"}'`), add the mod block to the cloned layout JSON, and merge `<name>/keys.json` into `$HOME\.config\herdr-app\keys.json` if present (asking before replacing existing bindings).
- Pushing to GitHub and pulling on Windows (or installing public mods via `herdr.dev/mods/...`) is an alternative to direct SSH sync when sharing across machines.

### 6.4 WSL2 Special Case (Same Windows Host)
- When developing inside WSL2 on the same Windows machine, the Windows Herdr home is mounted at `/mnt/c/Users/<win-user>/.config/herdr-app` (writable directly for hot-reload) and the Windows CLI is at `/mnt/c/Users/<win-user>/AppData/Local/Programs/herdr-app/herdr-app.exe`.
- Live status can be checked from WSL2 via:
  ```sh
  /mnt/c/Windows/System32/cmd.exe /c "C:\Users\<win-user>\AppData\Local\Programs\herdr-app\herdr-app.exe status" < /dev/null
  ```
- **Pitfall:** `herdr-app.exe check` invoked through WSL2 interop fails with `cannot open windows while headless` (no interactive Windows desktop session). Always run `herdr-app check` from a native Windows PowerShell/CMD terminal.

### 6.5 Verification Rule for Remote-Only Agents
- A remote-only agent cannot run `herdr-app check`, `herdr-app status`, or `herdr-app shot` against the local Windows desktop directly. Never claim those Windows checks passed unless they were actually executed on Windows; report what was verified on the remote host (`node --test`, `git diff`/`git status`) and provide the exact Windows deploy/check commands (or hand off deployment to a local Windows agent).

---

## 7. Privacy, Secrets & Screenshot Sanitization

Never commit real machine names, usernames, OS user paths, internal IPs, private project names, tokens, or passwords to this repository (including tests, specs, `RECIPE.md`, and screenshots).

### 7.1 Required Placeholders
- **Hostnames / SSH targets:** Use neutral names such as `local`, `remote-a`, `remote-b`, `remote-box`, or `<remote-host>`.
- **Usernames & home paths:** Use `demo`, `user`, `<user>`, `<win-user>`, `/home/demo/project`, or `C:\Users\demo\project`.
- **Secrets, tokens, passwords:** Use `<token>`, `<password>`, `example-token`, or `process.env.MY_VAR`.
- **IP addresses:** Use `127.0.0.1` or RFC 5737 documentation ranges (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`), never `10.x.x.x`, `192.168.x.x`, or `172.16-31.x.x`.

### 7.2 Automated Guards (Local Git Hook, Antigravity Project Hook & CI)
- **Local sensitive pattern list:** Copy `.sensitive-patterns.example` to `.sensitive-patterns.local` (gitignored) and list your private hostnames, machine names, or project keywords there. Never commit `.sensitive-patterns.local`.
- **Git `pre-commit` hook:** Enable on any fresh clone with:
  ```sh
  git config core.hooksPath .githooks
  ```
  `.githooks/pre-commit` runs `node scripts/check-sensitive.mjs --staged`, scanning staged text files, PNG metadata chunks, and OCR text inside staged screenshots (`tesseract`).
- **Project-scoped Antigravity hook:** `.agents/hooks.json` runs `.agents/hooks/privacy-guard.mjs` on `PreToolUse` (`write_file`, `edit_file`, `run_command`) to block writes containing secrets/real paths, disallow `--no-verify`, and require explicit confirmation (`force_ask`) before committing screenshots or pushing.
- **GitHub Actions CI:** `.github/workflows/privacy-guard.yml` runs `gitleaks`, `node scripts/check-sensitive.mjs --all --ci --strict-ocr`, and `node --test ./scripts/check-sensitive.test.js` on pushes and pull requests.

### 7.3 Screenshot Capture & Sanitization Workflow
1. **Prefer clean captures first:** Crop strictly to the mod's UI/overlay (avoid terminal history or sidebars showing real host/user paths) and use neutral demo folders (`C:\demo\sample-app` or `/tmp/demo-project`) when capturing file browsers.
2. **Keep raw captures out of git:** Save unredacted captures as `*.raw.png` (gitignored).
3. **Sanitize & strip metadata:** Use `scripts/sanitize-screenshot.mjs` before saving `<mod>/preview.png`:
   ```sh
   # Crop to mod panel, auto-redact detected sensitive OCR words, and strip PNG metadata
   node scripts/sanitize-screenshot.mjs --in mod.raw.png --out <mod>/preview.png --crop 596:1045:1320:55 --auto-redact

   # Or mask/rename a specific region (x,y,w,h:#bg[:replacementText])
   node scripts/sanitize-screenshot.mjs --in mod.raw.png --out <mod>/preview.png --box 40,12,220,24:#17191d:demo-host
   ```
4. **Visual inspection required:** Always open and visually inspect the final `<mod>/preview.png` before committing—OCR can miss low-contrast or tiny text.

