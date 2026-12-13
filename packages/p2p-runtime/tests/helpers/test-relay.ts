// A minimal relay speaking protocol v1, for tests: pairs two sockets on
// /v1/pair/<64 hex> (or one /v1/serve with one /v1/reach), sends `paired` to both, forwards binary frames, and
// closes the other side with 4000 when one leaves. It answers `ping` with
// `pong`, unless told to stop, as a relay that has gone away would. The real relay, with its
// limits, lives in workspace-sh/workspace-protocol (packages/relay).

import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';

export interface TestRelay {
  url: string;
  /** Meetings that paired, for assertions. */
  paired(): number;
  /** Sockets that asked for a meeting. */
  attempts(): number;
  /** Heartbeats received. */
  pings(): number;
  /** Stop answering heartbeats (and forwarding nothing else changes). */
  stopAnswering(): void;
  close(): Promise<void>;
}

export async function startTestRelay(): Promise<TestRelay> {
  const meetings = new Map<string, WebSocket[]>();
  let paired = 0;
  let pings = 0;
  let attempts = 0;
  let answering = true;
  const server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const m = /^\/v1\/(?:pair|serve|reach)\/([0-9a-f]{64})$/.exec(req.url ?? '');
    const list = m ? (meetings.get(m[1]!) ?? []) : [];
    if (!m || list.length >= 2) {
      socket.end('HTTP/1.1 409 Conflict\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    attempts++;
    wss.handleUpgrade(req, socket, head, (ws) => {
      list.push(ws);
      meetings.set(m[1]!, list);
      if (list.length === 2) {
        paired++;
        for (const s of list) s.send('paired');
      }
      ws.on('message', (data, binary) => {
        if (!binary && data.toString() === 'ping') {
          pings++;
          if (answering) ws.send('pong');
          return;
        }
        if (!binary || list.length < 2) return ws.close(4001);
        for (const s of list) if (s !== ws) s.send(data, { binary: true });
      });
      ws.on('close', () => {
        if (meetings.get(m[1]!) === list) meetings.delete(m[1]!);
        for (const s of list) if (s !== ws) s.close(4000);
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}`,
    attempts: () => attempts,
    paired: () => paired,
    pings: () => pings,
    stopAnswering: () => {
      answering = false;
    },
    close: () =>
      new Promise((r) => {
        for (const c of wss.clients) c.terminate();
        server.close(() => r());
      }),
  };
}
