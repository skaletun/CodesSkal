import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp, createRuntime, APP_VERSION, type AppRuntime } from './app.js';
import type { CreateRuntimeOptions } from './context.js';
import { attachPtyWebSocket } from './pty-socket.js';
export { MarketplaceService } from '../core/marketplace.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  open?: boolean;
  serveWeb?: boolean;
  runtime?: AppRuntime;
  runtimeOptions?: CreateRuntimeOptions;
  quiet?: boolean;
}

export interface RunningServer {
  server: http.Server;
  runtime: AppRuntime;
  url: string;
  port: number;
  host: string;
  close(): Promise<void>;
}

export function openInBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Opening the browser is best-effort; the URL is printed by the caller.
  }
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const runtime = options.runtime ?? createRuntime(options.runtimeOptions);
  const { app } = createApp({ runtime, serveWeb: options.serveWeb !== false });
  const host = options.host || process.env.CODESKAL_HOST || '127.0.0.1';
  const wantedPort = options.port ?? Number(process.env.CODESKAL_PORT || 4317);
  const server = http.createServer(app);
  const detachPty = attachPtyWebSocket(server, runtime);
  // Long-running SSE streams should not be cut by request timeouts.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      if (error.code === 'EADDRINUSE') {
        reject(new Error(`Порт ${wantedPort} уже занят. Запустите с другим портом: codeskal serve --port ${wantedPort + 1}`));
      } else {
        reject(error);
      }
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(wantedPort, host);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : wantedPort;
  const url = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${actualPort}`;
  if (options.open) openInBrowser(url);
  return {
    server,
    runtime,
    url,
    port: actualPort,
    host,
    async close() {
      detachPty();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Close idle keep-alive sockets (SSE clients) so shutdown is immediate.
        const anyServer = server as http.Server & { closeAllConnections?: () => void };
        anyServer.closeAllConnections?.();
      });
      // Socket teardown cancels the agents. Let them finish recording the interrupted turn before closing SQLite.
      const settled = Promise.allSettled([...runtime.activeChatRuns]);
      let grace: NodeJS.Timeout | undefined;
      await Promise.race([settled, new Promise<void>((resolve) => { grace = setTimeout(resolve, 3000); })]);
      clearTimeout(grace);
      if (runtime.activeChatRuns.size) void settled.then(() => runtime.close());
      else runtime.close();
    },
  };
}

function parseArgs(argv: string[]): { port?: number; host?: string; open?: boolean; help?: boolean } {
  const out: { port?: number; host?: string; open?: boolean; help?: boolean } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') out.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) out.port = Number(arg.slice(7));
    else if (arg === '--host') out.host = argv[++i];
    else if (arg.startsWith('--host=')) out.host = arg.slice(7);
    else if (arg === '--open') out.open = true;
    else if (arg === '--no-open') out.open = false;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('CodesSkal server\n\n  node dist/server.js [--port 4317] [--host 127.0.0.1] [--open]\n\nОбычно сервер запускается командой: codeskal serve');
    return;
  }
  const running = await startServer({ port: args.port, host: args.host, open: args.open });
  console.log(`\n  CodesSkal ${APP_VERSION} · студия запущена\n  ${running.url}\n  Данные: ${running.runtime.config ? running.runtime.store.file : ''}\n  Остановить: Ctrl+C\n`);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await running.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (process.send && process.env.CODESKAL_DESKTOP === '1') {
    process.on('message', (message) => {
      const request = message as { type?: string; id?: string; channel?: string } | null;
      if (request?.type !== 'install-desktop-update' ||
          (request.channel !== 'global' && request.channel !== 'latest') || typeof request.id !== 'string') return;
      const update = running.runtime.desktopUpdate;
      const channel = running.runtime.reloadConfig().updates?.channel ?? 'global';
      const status = channel !== request.channel ? 'channel-changed'
        : update.stopping || update.pendingWrites || update.activeChats || running.runtime.pendingApprovals.size
          ? 'busy' : 'accepted';
      if (status === 'accepted') update.stopping = true;
      process.send?.({ type: 'install-desktop-update-result', id: request.id, status }, () => {
        if (status === 'accepted') void shutdown();
      });
    });
  }
}

const invokedFile = process.argv[1] ? path.basename(process.argv[1]) : '';
const isDirectRun =
  /^server\.(js|ts)$/i.test(invokedFile) &&
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((error) => {
    console.error(`\nНе удалось запустить CodesSkal: ${(error as Error).message}\n`);
    process.exit(1);
  });
}

export { createApp, createRuntime, APP_VERSION };
export type { AppRuntime };
