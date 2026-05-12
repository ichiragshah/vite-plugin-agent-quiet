import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolve as pathResolve } from 'node:path';
import type { HmrContext, Plugin, ViteDevServer } from 'vite';

// In-memory fs state shared with the vi.mock factory. vi.hoisted ensures this
// initializes before the mock factory runs.
const fsState = vi.hoisted(() => ({
  files: new Map<string, { mtimeMs: number }>(),
  unlinkBehavior: 'normal' as 'normal' | 'throw-enoent',
}));

vi.mock('node:fs', () => {
  const enoent = (): NodeJS.ErrnoException => {
    const err = new Error('ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    return err;
  };
  return {
    statSync: vi.fn((path: string) => {
      const entry = fsState.files.get(path);
      if (!entry) throw enoent();
      return entry;
    }),
    unlinkSync: vi.fn((path: string) => {
      if (fsState.unlinkBehavior === 'throw-enoent' || !fsState.files.has(path)) {
        throw enoent();
      }
      fsState.files.delete(path);
    }),
  };
});

import * as nodeFs from 'node:fs';
import agentQuiet, { type AgentQuietOptions } from '../src/index';

const ROOT = '/test';
const DEFAULT_SENTINEL = pathResolve(ROOT, '.agent-editing');

const touch = (path: string, mtimeMs: number = Date.now()): void => {
  fsState.files.set(path, { mtimeMs });
};

const rm = (path: string): void => {
  fsState.files.delete(path);
};

interface Logger {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
}

interface ServerStub {
  ws: { send: ReturnType<typeof vi.fn> };
  httpServer: { once: ReturnType<typeof vi.fn> };
  config: { root: string; logger: Logger };
}

interface Fixture {
  plugin: Plugin;
  server: ServerStub;
  logger: Logger;
  closeCallback: () => void;
}

const setupPlugin = (opts: AgentQuietOptions = {}): Fixture => {
  const logger: Logger = { info: vi.fn(), warn: vi.fn() };
  const config = { root: ROOT, logger };
  const server: ServerStub = {
    ws: { send: vi.fn() },
    httpServer: { once: vi.fn() },
    config,
  };

  const plugin = agentQuiet(opts);
  // Plugin hooks are typed as ObjectHook<T> = T | { handler: T }. We emit the
  // function form in src, so cast through unknown to the call signature.
  const configResolved = plugin.configResolved as unknown as (cfg: typeof config) => void;
  const configureServer = plugin.configureServer as unknown as (s: ServerStub) => void;

  configResolved(config);
  configureServer(server);

  return {
    plugin,
    server,
    logger,
    closeCallback: () => {
      const call = server.httpServer.once.mock.calls.find((c) => c[0] === 'close');
      if (!call) throw new Error('close callback never registered');
      (call[1] as () => void)();
    },
  };
};

const handle = (plugin: Plugin, file: string): unknown => {
  const hook = plugin.handleHotUpdate as unknown as (ctx: HmrContext) => unknown;
  if (typeof hook !== 'function') throw new Error('handleHotUpdate not a function');
  const ctx: HmrContext = {
    file,
    modules: [],
    timestamp: Date.now(),
    read: async () => '',
    server: {} as ViteDevServer,
  };
  return hook(ctx);
};

beforeEach(() => {
  fsState.files.clear();
  fsState.unlinkBehavior = 'normal';
  vi.mocked(nodeFs.statSync).mockClear();
  vi.mocked(nodeFs.unlinkSync).mockClear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('vite-plugin-agent-quiet', () => {
  describe('handleHotUpdate', () => {
    it('passes HMR through when sentinel is absent', () => {
      const { plugin, server } = setupPlugin();
      expect(handle(plugin, '/test/foo.ts')).toBeUndefined();
      expect(server.ws.send).not.toHaveBeenCalled();
    });

    it('returns [] and queues the file when sentinel is present', () => {
      touch(DEFAULT_SENTINEL);
      const { plugin, server } = setupPlugin();
      expect(handle(plugin, '/test/foo.ts')).toEqual([]);
      expect(server.ws.send).not.toHaveBeenCalled();
    });

    it('deduplicates queued files across repeated edits to the same path', () => {
      touch(DEFAULT_SENTINEL);
      const { plugin, server, logger } = setupPlugin();
      handle(plugin, '/test/foo.ts');
      handle(plugin, '/test/foo.ts');
      handle(plugin, '/test/bar.ts');

      rm(DEFAULT_SENTINEL);
      vi.advanceTimersByTime(250);

      expect(server.ws.send).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith('[agent-quiet] coalesced 2 edits → 1 reload');
    });
  });

  describe('flush on sentinel removal', () => {
    it('emits exactly one full-reload when sentinel disappears with queued edits', () => {
      touch(DEFAULT_SENTINEL);
      const { plugin, server, logger } = setupPlugin();
      handle(plugin, '/test/foo.ts');

      rm(DEFAULT_SENTINEL);
      vi.advanceTimersByTime(250);

      expect(server.ws.send).toHaveBeenCalledTimes(1);
      expect(server.ws.send).toHaveBeenCalledWith({ type: 'full-reload', path: '*' });
      expect(logger.info).toHaveBeenCalledWith('[agent-quiet] coalesced 1 edits → 1 reload');
    });

    it('does not emit a reload when the queue is empty', () => {
      const { server, logger } = setupPlugin();
      touch(DEFAULT_SENTINEL);
      vi.advanceTimersByTime(250); // poller observes live
      rm(DEFAULT_SENTINEL);
      vi.advanceTimersByTime(250); // poller observes absent → flush, but queue is empty

      expect(server.ws.send).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('flushes even when the sentinel toggles within one poll period (sub-poll burst)', () => {
      const { plugin, server } = setupPlugin();
      touch(DEFAULT_SENTINEL);
      handle(plugin, '/test/foo.ts');
      rm(DEFAULT_SENTINEL);

      vi.advanceTimersByTime(250);

      expect(server.ws.send).toHaveBeenCalledTimes(1);
      expect(server.ws.send).toHaveBeenCalledWith({ type: 'full-reload', path: '*' });
    });
  });

  describe('stale sentinel', () => {
    it('treats the sentinel as absent when mtime is older than staleMs and unlinks it', () => {
      touch(DEFAULT_SENTINEL, Date.now());
      const { plugin, server } = setupPlugin();
      handle(plugin, '/test/foo.ts');

      vi.setSystemTime(Date.now() + 61_000);
      vi.advanceTimersByTime(250);

      expect(server.ws.send).toHaveBeenCalledTimes(1);
      expect(vi.mocked(nodeFs.unlinkSync)).toHaveBeenCalledWith(DEFAULT_SENTINEL);
    });

    it('swallows ENOENT when the stale unlink races with external removal', () => {
      touch(DEFAULT_SENTINEL, Date.now());
      const { plugin } = setupPlugin();
      handle(plugin, '/test/foo.ts');

      fsState.unlinkBehavior = 'throw-enoent';
      vi.setSystemTime(Date.now() + 61_000);

      expect(() => vi.advanceTimersByTime(250)).not.toThrow();
    });
  });

  describe('options', () => {
    it('suppresses log output when log: false but still flushes', () => {
      touch(DEFAULT_SENTINEL);
      const { plugin, server, logger } = setupPlugin({ log: false });
      handle(plugin, '/test/foo.ts');
      rm(DEFAULT_SENTINEL);
      vi.advanceTimersByTime(250);

      expect(server.ws.send).toHaveBeenCalledTimes(1);
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('resolves a custom sentinel filename relative to Vite root', () => {
      const customPath = pathResolve(ROOT, 'custom.lock');
      touch(customPath);
      const { plugin } = setupPlugin({ sentinel: 'custom.lock' });

      expect(handle(plugin, '/test/foo.ts')).toEqual([]);
    });
  });

  describe('teardown', () => {
    it('clears the poll interval when httpServer close fires', () => {
      const { plugin, server, closeCallback } = setupPlugin();
      closeCallback();

      touch(DEFAULT_SENTINEL);
      handle(plugin, '/test/foo.ts');
      rm(DEFAULT_SENTINEL);
      vi.advanceTimersByTime(1000);

      expect(server.ws.send).not.toHaveBeenCalled();
    });
  });
});
