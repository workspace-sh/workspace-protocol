// One child for everything an app has open.
//
// A device has one network key, and a swarm keeps one connection per key.
// Two children of one app are two swarms with the same key, so a device
// that meets both takes the second for a duplicate and drops the first:
// with two workspaces shared with the same device, neither stays connected.
// In one child they use one swarm, and one connection carries them all.

import { NodeTransport, type NodeTransportOptions } from './transport.node.ts';
import type { Transport } from './transport-contract.ts';

interface SharedChild {
  transport: Transport;
  users: number;
}

const children = new Map<string, SharedChild>();

/**
 * A use of the child this process shares for `opts`, started by the first and
 * ended when the last is closed. Closing one leaves the others' child running.
 * A child that has exited is not used again: the next use starts another.
 */
export function shareChild(
  opts: NodeTransportOptions = {},
  spawn: (opts: NodeTransportOptions) => Transport = (o) => new NodeTransport(o),
): Transport {
  const key = JSON.stringify([opts.nodeBin, opts.nodeArgs, opts.scriptPath]);
  let child = children.get(key);
  if (child === undefined || child.transport.closed) {
    child = { transport: spawn(opts), users: 0 };
    children.set(key, child);
  }
  child.users++;
  return use(key, child);
}

function use(key: string, child: SharedChild): Transport {
  const { transport } = child;
  const off = new Set<() => void>();
  let released = false;
  const hear = (stop: () => void) => {
    const once = () => {
      off.delete(once);
      stop();
    };
    off.add(once);
    return once;
  };
  return {
    send: (line) => transport.send(line),
    onMessage: (cb) => hear(transport.onMessage(cb)),
    onExit: (cb) => hear(transport.onExit(cb)),
    get closed() {
      return released || transport.closed;
    },
    async close() {
      if (released) return;
      released = true;
      for (const stop of [...off]) stop();
      child.users--;
      if (child.users > 0) return;
      // Before it has gone, so what opens next starts its own.
      if (children.get(key) === child) children.delete(key);
      await transport.close();
    },
  };
}
