// What Autobase writes for a block reaches the disk together.
//
// On a device that has written, or that signs the base's order, Autobase
// 7.28.2 commits twice each time it applies blocks (`ApplyState._flush`):
// first the blocks and the views they were applied to, then the record of how
// far the views have got. Killed between the two, a device opens again with
// views ahead of that record, and applies the last blocks a second time: an
// entry is in the log twice. Opened offline like that and then again, the base
// waits for a peer before it opens at all. On the device that signs the order,
// the doubled block is signed.
//
// Here the record goes into the first commit too. The second then only adds
// signatures. Reported as holepunchto/autobase#394; this file can go once a
// release holds the fix (tests/whole-commits.test.ts says whether it does).

// Deep imports, as transport-form.ts makes: the commit has no public hook.
// Autobase is pinned to one exact version.
import ApplyState from 'autobase/lib/apply-state.js';
import caps from 'autobase/lib/caps.js';

const flush = ApplyState.prototype._flush;

ApplyState.prototype._flush = async function (localNodes: unknown) {
  // As `_flush` itself writes it, later. Nothing is on the disk yet: this
  // joins the blocks and views in what the first commit writes.
  this.localState.setBootRecord({
    version: caps.BOOT_RECORD_VERSION,
    key: this.key,
    systemLength: this.systemView.indexedLength,
    indexersUpdated: false,
    fastForwarding: false,
    recoveries: this.base.recoveries,
  });
  await this.localState.flush();
  return flush.call(this, localNodes);
};
