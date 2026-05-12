# Aider

## What this would do

Maintain the `.agent-editing` sentinel during Aider's edit cycles so `vite-plugin-agent-quiet` can coalesce HMR cycles into one reload per turn.

## Conceptual hooks

- **Before any file write:** `touch .agent-editing`
- **After Aider finishes applying the model's changes:** `rm -f .agent-editing`

Aider exposes pre-commit and post-commit hooks via `.aider.conf.yml`, which is the most likely integration point. The boundary between "model started writing" and "model finished" maps reasonably well to these.

## Status

**Not tested by the maintainer.** I don't use Aider day-to-day and don't want to ship a config I haven't verified end-to-end.

If you use Aider, please open a PR with a working config (or an issue describing whichever hook surface fits best). Reports from real Aider workflows are welcome.
