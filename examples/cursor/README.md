# Cursor

## What this would do

Maintain the `.agent-editing` sentinel during Cursor's agent edit bursts so `vite-plugin-agent-quiet` can coalesce HMR cycles into one reload per turn.

## Conceptual hooks

- **Before any file write:** `touch .agent-editing`
- **After the agent finishes its turn:** `rm -f .agent-editing`

The exact mechanism depends on Cursor's extension/automation surface — whether it exposes pre-edit and post-turn hooks, or whether this needs to be wired through a wrapper script.

## Status

**Not tested by the maintainer.** I don't use Cursor as my daily driver and don't want to ship a config I haven't verified.

If you use Cursor and get this working, please open a PR with the config (or an issue describing where Cursor's hook surface gets in the way). Real-world configs from Cursor users are the best path to a tested example here.
