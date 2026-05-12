import { createServer, type ViteDevServer } from 'vite';
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import agentQuiet from '../src/index';

interface WsMessage {
  type: string;
}

interface Result {
  cycles: number;
  durationMs: number;
}

const N = 8;
const EDIT_DELAY_MS = 150;
const SETTLE_MS = 2000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function runScenario(withPlugin: boolean): Promise<Result> {
  // realpath avoids macOS /var ↔ /private/var symlink mismatch between
  // chokidar (reports /var/...) and Vite's module graph (stores realpath).
  const tmpDir = await realpath(await mkdtemp(join(tmpdir(), 'agent-quiet-bench-')));
  let server: ViteDevServer | undefined;

  try {
    await mkdir(join(tmpDir, 'src'));
    await writeFile(
      join(tmpDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
    );
    const imports: string[] = [];
    for (let i = 0; i < N; i++) {
      imports.push(`import './mod${i}.js';`);
      await writeFile(
        join(tmpDir, 'src', `mod${i}.js`),
        `export const v = ${i};\nif (import.meta.hot) import.meta.hot.accept();\n`,
      );
    }
    await writeFile(join(tmpDir, 'src', 'main.js'), `${imports.join('\n')}\n`);

    const port = 40000 + Math.floor(Math.random() * 10000);
    server = await createServer({
      root: tmpDir,
      logLevel: 'silent',
      configFile: false,
      plugins: withPlugin ? [agentQuiet({ log: false })] : [],
      server: { port, strictPort: true },
    });
    await server.listen();

    const addr = server.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('No port');

    // Populate the module graph so Vite has work to broadcast on file change.
    for (let i = 0; i < N; i++) {
      await fetch(`http://localhost:${addr.port}/src/mod${i}.js`).then((r) => r.text());
    }
    await fetch(`http://localhost:${addr.port}/src/main.js`).then((r) => r.text());

    // Spy on server.ws.send — captures every HMR broadcast Vite emits,
    // independent of whether a real browser client has subscribed.
    const messages: WsMessage[] = [];
    const originalSend = server.ws.send.bind(server.ws);
    server.ws.send = ((payload: unknown, ...rest: unknown[]) => {
      if (
        typeof payload === 'object' && payload !== null && 'type' in payload &&
        ((payload as { type: string }).type === 'update' || (payload as { type: string }).type === 'full-reload')
      ) {
        messages.push(payload as WsMessage);
      }
      return originalSend(payload as Parameters<typeof originalSend>[0], ...(rest as []));
    }) as typeof server.ws.send;

    await sleep(200);
    messages.length = 0;

    const sentinel = join(tmpDir, '.agent-editing');
    const start = Date.now();

    if (withPlugin) await writeFile(sentinel, '');

    for (let i = 0; i < N; i++) {
      await writeFile(
        join(tmpDir, 'src', `mod${i}.js`),
        `export const v = ${Date.now()};\nif (import.meta.hot) import.meta.hot.accept();\n`,
      );
      await sleep(EDIT_DELAY_MS);
    }

    if (withPlugin) await unlink(sentinel);

    await sleep(SETTLE_MS);
    return { cycles: messages.length, durationMs: Date.now() - start };
  } finally {
    await server?.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function row(label: string, a: string, b: string): string {
  return `${label.padEnd(12)}${a.padEnd(18)}${b}`;
}

async function main(): Promise<void> {
  const viteVersion = (createRequire(import.meta.url)('vite/package.json') as { version: string }).version;
  const workloadSec = ((N - 1) * EDIT_DELAY_MS / 1000).toFixed(1);

  process.stdout.write('vite-plugin-agent-quiet benchmark\n');
  process.stdout.write('=================================\n\n');
  process.stdout.write(`Workload: ${N} file edits over ${workloadSec}s, then ${SETTLE_MS / 1000}s settle\n\n`);

  const baseline = await runScenario(false);
  const treated = await runScenario(true);

  process.stdout.write(`${row('', 'Without plugin', 'With plugin')}\n`);
  process.stdout.write(`${row('Cycles', String(baseline.cycles), String(treated.cycles))}\n`);
  process.stdout.write(`${row('Duration', `${baseline.durationMs}ms`, `${treated.durationMs}ms`)}\n\n`);
  process.stdout.write(`Measured on Node ${process.version}, ${process.platform}, Vite ${viteVersion}. Your numbers will vary.\n`);
}

main().catch((err) => {
  process.stderr.write(`benchmark failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
