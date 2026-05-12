import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { WebSocket } from 'ws';
import { mkdir, mkdtemp, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import agentQuiet from '../src/index';

interface WsMessage {
  type: string;
  [key: string]: unknown;
}

const STALE_MS = 1000;
const POLL_CYCLES_MS = 600; // Two 250ms poll cycles plus jitter buffer.

let tmpDir: string;
let server: ViteDevServer;
let ws: WebSocket;
const messages: WsMessage[] = [];

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const sentinelPath = (): string => join(tmpDir, '.agent-editing');

const touchSentinel = (): Promise<void> => writeFile(sentinelPath(), '');

const removeSentinel = async (): Promise<void> => {
  try {
    await unlink(sentinelPath());
  } catch {
    // Already gone — fine.
  }
};

const writeModule = (name: string): Promise<void> =>
  writeFile(
    join(tmpDir, 'src', name),
    `export const value = ${Date.now()};\nif (import.meta.hot) import.meta.hot.accept();\n`,
  );

const filterByType = (type: string): WsMessage[] =>
  messages.filter((m) => m.type === type);

beforeAll(async () => {
  // realpath defends against the macOS /var ↔ /private/var symlink: Vite stores
  // the realpath, chokidar reports the symlink-side path. Aligning here keeps
  // file-change → module-graph lookups consistent on every platform.
  tmpDir = await realpath(await mkdtemp(join(tmpdir(), 'agent-quiet-')));
  await mkdir(join(tmpDir, 'src'));

  await writeFile(
    join(tmpDir, 'index.html'),
    '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
  );
  await writeFile(
    join(tmpDir, 'src', 'main.js'),
    "import './a.js';\nimport './b.js';\n",
  );
  await writeModule('a.js');
  await writeModule('b.js');

  // Random high port — Vite 6 treats port 0 as falsy and falls back to 5173,
  // which collides with anyone running another Vite dev server locally.
  const chosenPort = 40000 + Math.floor(Math.random() * 10000);
  server = await createServer({
    root: tmpDir,
    logLevel: 'silent',
    configFile: false,
    plugins: [agentQuiet({ staleMs: STALE_MS })],
    server: { port: chosenPort, strictPort: true },
  });
  await server.listen();

  const addr = server.httpServer?.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Vite dev server did not bind to a numeric port');
  }
  const port = addr.port;

  ws = new WebSocket(`ws://localhost:${port}`, 'vite-hmr');
  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString()) as WsMessage;
      messages.push(msg);
    } catch {
      // Non-JSON frames are not part of Vite's HMR protocol.
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await wait(150); // Drain the initial `connected` greeting.
}, 15_000);

afterAll(async () => {
  if (ws?.readyState === WebSocket.OPEN) ws.close();
  await server?.close();
  await rm(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await removeSentinel();
  await wait(POLL_CYCLES_MS); // Let any in-flight flush settle into messages.
  messages.length = 0;
});

// Baseline passthrough test omitted — requires the macOS realpath workaround
// (see benchmark/hmr-cycles.ts) and verifies Vite's broadcast machinery, not
// the plugin contract. The unit suite already covers passthrough.
describe('integration: vite-plugin-agent-quiet', () => {
  it('coalesces multiple edits into exactly one full-reload', async () => {
    await touchSentinel();
    await wait(300); // Let the poller observe the sentinel as live.

    messages.length = 0;

    await writeModule('a.js');
    await wait(150);
    await writeModule('b.js');
    await wait(150);
    await writeModule('a.js');
    await wait(300);

    // No HMR traffic should escape while the sentinel is held.
    expect(filterByType('update')).toHaveLength(0);
    expect(filterByType('full-reload')).toHaveLength(0);

    await removeSentinel();
    await wait(POLL_CYCLES_MS);

    expect(filterByType('full-reload')).toHaveLength(1);
    expect(filterByType('update')).toHaveLength(0);
  });

  it('recovers from a stale sentinel by unlinking and emitting one full-reload', async () => {
    await touchSentinel();
    await wait(300);
    await writeModule('a.js');
    await wait(200);

    messages.length = 0;

    // Wait past staleMs + one poll cycle so the stale-recovery branch runs.
    await wait(STALE_MS + POLL_CYCLES_MS);

    expect(filterByType('full-reload')).toHaveLength(1);
    await expect(stat(sentinelPath())).rejects.toThrow();
  });

  it('does not emit a phantom reload when the queue is empty', async () => {
    await touchSentinel();
    await wait(300);

    messages.length = 0;

    await removeSentinel();
    await wait(POLL_CYCLES_MS);

    expect(filterByType('full-reload')).toHaveLength(0);
    expect(filterByType('update')).toHaveLength(0);
  });
});
