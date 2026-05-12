import { statSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Logger, Plugin, ViteDevServer } from 'vite';

export interface AgentQuietOptions {
  /** Sentinel filename, resolved relative to Vite root. */
  sentinel?: string;
  /** Treat the sentinel as dead after this many ms without modification. */
  staleMs?: number;
  /** Print one line per resume: `[agent-quiet] coalesced N edits → 1 reload`. */
  log?: boolean;
}

interface ResolvedOptions {
  sentinel: string;
  staleMs: number;
  log: boolean;
}

const POLL_MS = 250;
const PLUGIN_NAME = 'vite-plugin-agent-quiet';

/**
 * Vite plugin that pauses HMR while a sentinel file exists, queues edits, and
 * emits a single full-reload when the sentinel disappears. Dev-server only.
 */
export default function agentQuiet(options: AgentQuietOptions = {}): Plugin {
  const resolved: ResolvedOptions = {
    sentinel: options.sentinel ?? '.agent-editing',
    staleMs: options.staleMs ?? 60_000,
    log: options.log ?? true,
  };

  let sentinelPath = '';
  const queued = new Set<string>();
  let sentinelActive = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let logger: Logger | undefined;

  // Returns true if the sentinel exists and is not stale. Side-effect: if it
  // exists but is stale, unlink it best-effort so we don't keep tripping.
  const isSentinelLive = (): boolean => {
    try {
      const stat = statSync(sentinelPath);
      const age = Date.now() - stat.mtimeMs;
      if (age > resolved.staleMs) {
        try {
          unlinkSync(sentinelPath);
        } catch {
          // Best-effort: another process may have removed it already.
        }
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const flush = (server: ViteDevServer): void => {
    if (queued.size === 0) return;
    const count = queued.size;
    queued.clear();
    server.ws.send({ type: 'full-reload', path: '*' });
    if (resolved.log) {
      logger?.info(`[agent-quiet] coalesced ${count} edits → 1 reload`);
    }
  };

  return {
    name: PLUGIN_NAME,
    apply: 'serve',

    configResolved(config) {
      sentinelPath = resolve(config.root, resolved.sentinel);
      logger = config.logger;
    },

    configureServer(server) {
      pollTimer = setInterval(() => {
        const live = isSentinelLive();
        if (sentinelActive && !live) {
          flush(server);
        }
        sentinelActive = live;
      }, POLL_MS);
      // Don't block process exit on our timer.
      pollTimer.unref?.();

      server.httpServer?.once('close', () => {
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = undefined;
      });
    },

    handleHotUpdate(ctx) {
      if (isSentinelLive()) {
        sentinelActive = true;
        queued.add(ctx.file);
        return [];
      }
      return undefined;
    },

    async buildEnd() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    },
  };
}

export { agentQuiet };
