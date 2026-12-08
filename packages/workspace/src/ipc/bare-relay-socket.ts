// A relay WebSocket for Bare, which has no global WebSocket.
//
// The relay client (@workspace.sh/p2p-runtime's relay.ts) speaks to the small
// browser-shaped surface it names RelaySocket: `onopen`/`onmessage`/`onclose`/
// `onerror`, `send`, `close`, `readyState`, `binaryType`. `bare-ws` is Bare's
// WebSocket, but a stream: it emits `message` with a payload and a binary
// flag, and is written to. This file gives one the shape of the other, for
// the relay client only; it is not installed as a global, so nothing else
// mistakes it for a full WebSocket.

import b4a from 'b4a';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types for the CommonJS entry under this project's settings
import ws from 'bare-ws';

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

interface BareWsSocket {
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (payload: Uint8Array, binary: boolean) => void): void;
  on(event: 'close', cb: () => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  resume(): void;
  write(data: Uint8Array | string): boolean;
  close(code?: number, reason?: string): void;
  destroy(err?: Error): void;
  readonly closeCode?: number;
}

class BareRelaySocket {
  binaryType = 'arraybuffer';
  readyState = CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  private readonly socket: BareWsSocket;

  constructor(url: string) {
    this.socket = new ws.Socket(url) as BareWsSocket;
    this.socket.on('open', () => {
      this.readyState = OPEN;
      this.onopen?.({});
    });
    this.socket.on('message', (payload, binary) => {
      const data = binary
        ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
        : b4a.toString(payload, 'utf8');
      this.onmessage?.({ data });
    });
    this.socket.on('error', (err) => {
      this.onerror?.(err);
    });
    this.socket.on('close', () => {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      this.onclose?.({ code: this.socket.closeCode });
    });
    // Messages are taken from `message`; keep the stream flowing so its
    // read queue never fills and pauses the socket.
    this.socket.resume();
  }

  send(data: Uint8Array | string): void {
    if (this.readyState !== OPEN) throw new Error('relay socket is not open');
    // A Buffer goes out as a binary frame, a string as a text one.
    this.socket.write(typeof data === 'string' || b4a.isBuffer(data) ? data : b4a.from(data));
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === CLOSING || this.readyState === CLOSED) return;
    if (this.readyState === CONNECTING) {
      this.readyState = CLOSED;
      this.socket.destroy();
      return;
    }
    this.readyState = CLOSING;
    this.socket.close(code, reason);
  }
}

/** Opens a relay WebSocket on Bare: the `socket` option of the relay client. */
export function bareRelaySocket(url: string): BareRelaySocket {
  return new BareRelaySocket(url);
}
