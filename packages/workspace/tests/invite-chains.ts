// Invite links hold their key's seed alone (workspace-protocol#197). Tests that
// claim by hand, as a joining device would once it has the chain, read the
// chain the making device returned with the link.

import b4a from 'b4a';
import { decodeInvite, type InviteToken } from '@workspace.sh/portable-bootstrap';

import { Workspace } from '../src/index.ts';

const chains = new Map<string, Uint8Array>();
const seedText = (link: string) => link.slice(link.indexOf('#invite=') + '#invite='.length);

const made = Workspace.prototype.createInvite;
Workspace.prototype.createInvite = async function (this: Workspace, ...args: Parameters<typeof made>) {
  const invite = await made.apply(this, args);
  if (invite.record.chain) chains.set(seedText(invite.link), b4a.from(invite.record.chain, 'base64'));
  return invite;
};

/** An invite link's seed, and the chain its maker returned with it. */
export function tokenOf(link: string): Required<InviteToken> {
  const { seed } = decodeInvite(seedText(link));
  const chain = chains.get(seedText(link));
  if (chain === undefined) throw new Error('no chain known for that link');
  return { seed, chain };
}
