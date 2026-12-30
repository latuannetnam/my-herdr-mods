# my-herdr-mods

Community mods for [Herdr](https://herdr.dev), built natively with `gpui-kit` and `gpui-base`.

Each mod folder is laid out like `~/.config/herdr-app` (without a `layouts/` folder) so your coding agent can install it directly or rebuild it from its `RECIPE.md`.

## Mods

| Mod | Description | Install Prompt |
| --- | --- | --- |
| [**my-files**](my-files/) | Lazy file browser for the focused pane's folder with native GPUI Markdown (`TextView.markdown`), interactive Mermaid diagram preview (`.md` with Mermaid fences and `.mmd`/`.mermaid` with per-diagram zoom/pan/Focus Modal), interactive local/remote HTML & SVG preview (via a loopback Node + headless Edge/Chrome daemon with offline-by-default CSP, split panes, and overlay window), native PNG/JPEG viewing (`Fit \| 100%`, zoom/pan, checkerboard), cross-platform terminal TUI editor launching (`nvim`, `hx`, `micro`, `edit`, `vim`, `nano`, `vi` on Windows, Linux, macOS, and WSL), live reload, and clickable links. | `Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/latuannetnam/my-herdr-mods--my-files` |
| [**agent-quota**](agent-quota/) | AGY and Codex quota pills, a live context meter for the focused AGY or Codex chat, and a tabbed Quota Hub popup (`All \| AGY \| Codex`). See the [recipe](agent-quota/RECIPE.md) for context hook setup. | `Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/latuannetnam/my-herdr-mods--agent-quota` |
| [**file-transfer**](file-transfer/) | Standalone WinSCP-style dual-pane file browser and persistent transfer queue (`Local ↔ Remote`, `Remote ↔ Remote` RAM relay, `Local ↔ Local`) with streaming SHA-256 verification, `.herdr-part` Pause/Resume, conflict resolution, and optional `agent-quota`/`my-files` hooks. | `Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/latuannetnam/my-herdr-mods--file-transfer` |

### Codex context in Herdr

The Codex quota pill works independently of the `Ctx` pill. For per-chat usage, [configure and trust the four Codex hooks](agent-quota/RECIPE.md#codex-session-context-setup), then complete a prompt in each new chat.

**Known issue with multiple tabs.** A shared Codex daemon can send the new tab's reading to an older tab. Herdr's built-in Codex launcher uses `--no-daemon`. When starting Codex from a shell, run `codex --no-daemon` in each tab.

## Structure

```
my-herdr-mods/
├── my-files/
│   ├── RECIPE.md
│   ├── preview.png
│   └── mods/my-files/
└── agent-quota/
    ├── RECIPE.md
    ├── preview.png
    └── mods/agent-quota/
└── file-transfer/
    ├── RECIPE.md
    ├── preview.png
    ├── keys.json
    └── mods/file-transfer/
```

## Testing

All mods include zero-dependency Node.js (`node:test`) unit/integration test suites:

```sh
node --test my-files/mods/my-files/helpers.test.js my-files/mods/my-files/markdown-mermaid.test.js my-files/mods/my-files/html-daemon.test.js agent-quota/mods/agent-quota/helpers.test.js file-transfer/mods/file-transfer/helpers.test.js file-transfer/mods/file-transfer/daemon.test.js
herdr-app check my-files/mods/my-files
herdr-app check agent-quota/mods/agent-quota
herdr-app check file-transfer/mods/file-transfer
```
