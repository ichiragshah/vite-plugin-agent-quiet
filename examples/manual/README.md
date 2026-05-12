# Manual / shell wrapper

For anyone driving an agent loop from a shell script — or running an agent that doesn't have a hook surface — the sentinel pattern is straightforward to wire up manually.

## The pattern

- Before the agent starts mutating files: `touch .agent-editing`
- After the agent finishes (success, failure, or interrupt): `rm -f .agent-editing`

## Example: wrap an arbitrary command

```sh
#!/usr/bin/env bash
# wrap-agent.sh — run a command with the agent-quiet sentinel held for its lifetime.
set -euo pipefail

trap 'rm -f .agent-editing' EXIT
touch .agent-editing
"$@"
```

Usage:

```sh
chmod +x wrap-agent.sh
./wrap-agent.sh my-agent-binary --some-flag
```

The `trap ... EXIT` covers the success, failure, and Ctrl+C paths, so the sentinel is never left behind. If something does leak (e.g. a `SIGKILL`), the plugin's `staleMs` recovery (default 60s) cleans it up.

## When to use this

- A custom agent harness that doesn't expose hooks.
- A CI step that does code generation and runs the dev server simultaneously.
- A makefile target that orchestrates code mutation + reload behavior.
