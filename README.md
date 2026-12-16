# my-herdr-mods

Community mods for [Herdr](https://herdr.dev), built natively with `gpui-kit` and `gpui-base`.

Each mod folder is laid out like `~/.config/herdr-app` (without a `layouts/` folder) so your coding agent can install it directly or rebuild it from its `RECIPE.md`.

## Mods

| Mod | Description | Install Prompt |
| --- | --- | --- |
| [**my-files**](my-files/) | Lazy file browser for the focused pane's folder with native GPUI Markdown (`TextView.markdown`) rendering, a `Preview \| Raw` toggle, live reload on disk changes, and clickable relative/external links. | `Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/latuannetnam/my-herdr-mods--my-files` |
| [**agent-quota**](agent-quota/) | AGY and Codex quota pills, a live context meter for the focused AGY or Codex chat, and a tabbed Quota Hub popup (`All \| AGY \| Codex`). See the [recipe](agent-quota/RECIPE.md) for context hook setup. | `Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/latuannetnam/my-herdr-mods--agent-quota` |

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
```

## Testing

Both mods include zero-dependency Node.js (`node:test`) unit test suites:

```sh
node --test my-files/mods/my-files/helpers.test.js agent-quota/mods/agent-quota/helpers.test.js
herdr-app check my-files/mods/my-files
herdr-app check agent-quota/mods/agent-quota
```
