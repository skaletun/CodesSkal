import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { AppRuntime } from './context.js';

/**
 * Upgrades GET /api/pty/:id to a WebSocket carrying JSON frames:
 * client → server: {type:'input', data}, {type:'resize', cols, rows}, {type:'ping'}
 * server → client: {type:'ready', ...}, {type:'output', data}, {type:'exit', exitCode, signal}, {type:'pong'}
 */
export function attachPtyWebSocket(server: http.Server, runtime: AppRuntime): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return;
    }
    const match = /^\/api\/pty\/([^/]+)$/.exec(url.pathname);
    if (!match) return;
    const id = decodeURIComponent(match[1]);
    const session = runtime.pty.get(id);
    if (!session) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleConnection(ws, id, url, runtime));
  };
  server.on('upgrade', onUpgrade);

  function handleConnection(ws: WebSocket, id: string, url: URL, rt: AppRuntime): void {
    let alive = true;
    const send = (payload: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // ignore
        }
      }
    };
    const session = rt.pty.get(id);
    if (!session) {
      send({ type: 'error', message: 'Терминальная сессия не найдена.' });
      ws.close(4404, 'not found');
      return;
    }
    if (url.searchParams.has('cols') && url.searchParams.has('rows')) {
      rt.pty.resize(id, Number(url.searchParams.get('cols')), Number(url.searchParams.get('rows')));
    }
    const current = rt.pty.get(id) ?? session;
    const unsubscribe = rt.pty.subscribe(id, {
      data: (data) => send({ type: 'output', data }),
      exit: (event) => {
        send({ type: 'exit', exitCode: event.exitCode, signal: event.signal });
        try {
          ws.close(1000, 'exited');
        } catch {
          // ignore
        }
      },
    });
    send({ type: 'ready', id, cwd: current.cwd, shell: current.shellId, shellLabel: current.shellLabel, cols: current.cols, rows: current.rows, pid: current.pid });
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(message.type ?? '');
      if (type === 'input' && typeof message.data === 'string') {
        alive = true;
        rt.pty.write(id, message.data);
      } else if (type === 'resize') {
        rt.pty.resize(id, Number(message.cols), Number(message.rows));
      } else if (type === 'ping') {
        alive = true;
        send({ type: 'pong', at: Date.now() });
      }
    });
    const heartbeat = setInterval(() => {
      if (!alive && ws.readyState === WebSocket.OPEN) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      alive = false;
      send({ type: 'ping', at: Date.now() });
    }, 25_000);
    heartbeat.unref?.();
    ws.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
    ws.on('error', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  return () => {
    server.off('upgrade', onUpgrade);
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
  };
}
