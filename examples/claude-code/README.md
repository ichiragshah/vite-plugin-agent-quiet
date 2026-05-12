# Claude Code

This is the Claude Code hook configuration for `vite-plugin-agent-quiet`. It maintains the `.agent-editing` sentinel during Claude's edit bursts so the plugin can coalesce HMR cycles into one reload per turn.

## Prerequisites

- [Claude Code](https://claude.com/claude-code) installed.
- `vite-plugin-agent-quiet` already added to your `vite.config.ts`. See the [root README](../../README.md) if you haven't done that yet.

## Install

1. Copy `.claude/settings.json` into your project root, preserving the `.claude/` directory:

   ```sh
   mkdir -p .claude
   cp /path/to/this/example/.claude/settings.json .claude/settings.json
   ```

2. Add the sentinel filename to your project's `.gitignore`:

   ```sh
   echo '.agent-editing' >> .gitignore
   ```

3. If Claude Code was already running in the project, exit and restart it so the hooks load.

4. Verify the wiring by asking Claude to edit a few files. You should see a line like this in your Vite terminal:

   ```
   [agent-quiet] coalesced 4 edits → 1 reload
   ```

## What the hooks do

| Hook | When it fires | What it runs | Plugin behavior it enables |
|---|---|---|---|
| `PreToolUse` (matcher: `Edit\|Write\|MultiEdit`) | Before every file mutation Claude makes | `touch .agent-editing` | Tells the plugin to pause HMR and start queuing edits |
| `Stop` | When Claude's turn ends | `rm -f .agent-editing` | Tells the plugin to flush the queue and emit one reload |
| `SubagentStop` | When a Claude subagent finishes its turn | `rm -f .agent-editing` | Same as `Stop`, but for subagent boundaries |

The plugin polls the sentinel every 250ms and emits exactly one `full-reload` once the file disappears.

## Troubleshooting

- **No `coalesced ... edits` log in the Vite terminal.** Check that the plugin is in `vite.config.ts` and that the sentinel filename in the hook commands matches the plugin's `sentinel` option (default `.agent-editing`).
- **Sentinel left behind after a Claude Code crash.** The plugin auto-recovers after `staleMs` (default 60s). To resume immediately, run `rm -f .agent-editing` yourself.
- **Hooks don't seem to fire.** Run `/hooks` inside Claude Code to inspect the loaded configuration. The `PreToolUse` matcher and the three commands above should all appear.
- **Edits during a Claude turn still trigger separate HMR cycles.** The sentinel may not be getting created before the edit completes. Confirm `.agent-editing` is being created during a turn — e.g. `ls -la .agent-editing` mid-turn — and check the Vite root matches the directory the hooks run in.

## Windows

The hook commands above use POSIX `touch` and `rm -f`. Claude Code on Windows is overwhelmingly used via WSL, where these work as-is. Native-Windows hook syntax (PowerShell equivalents) is a v1.x problem — open an issue if you need it.
