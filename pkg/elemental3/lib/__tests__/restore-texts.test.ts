// The texts of the restore that describe what happens to workers and to pods that keep running. Since 0.7.6 the restore
// controller moves the revision of the restored cluster forward itself (reports/RESTOREFIX.md); the page only says so.
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const l10n = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'l10n', 'en-us.yaml'), 'utf8')).elemental3.restore;

describe('restore texts (0.7.6)', () => {
  it('the rebuild confirmation says that the controller does not wait for the cluster to catch up, and what is left of the limit', () => {
    const t: string = l10n.lost.confirm.workers;

    expect(t).toContain('Worker machines are not replaced');
    expect(t).toContain('writes to the restored cluster until its revision is past the one it last read from the cluster before the loss');
    expect(t).toContain('restarts the API servers');
    expect(t).toContain('It writes for at most 2 hours');
    expect(t).toContain('130 minutes after the new control plane answers, the request ends as Failed');
    // the claim of 0.7.5, which the controller no longer leaves true
    expect(t).not.toContain('How long that takes grows with the age of the snapshot');
  });

  it('the progress of a rebuild names the writes, the agent restart and the API server restart', () => {
    const t: string = l10n.rebuildPhase.Verifying;

    expect(t).toContain('until its revision is past the one it last read before the loss');
    expect(t).toContain('restarts the API servers so that every client from before lists again');
    expect(t).not.toContain('tried again until a worker starts the pod that does it');
  });

  it('a restore in place says that the revision is moved before the other nodes join, and that it costs time for an old snapshot', () => {
    expect(l10n.phase.Restoring).toContain('until its revision is past the one from before the restore');
    expect(l10n.phase.Restoring).toContain('after that the other nodes join again');
    expect(l10n.confirm.restarts).toContain('No machine is replaced');
    expect(l10n.confirm.restarts).toContain('the older the snapshot, the longer that takes');
  });

  it('the warning for a cluster that was upgraded in place says what was seen, not that it is untested', () => {
    for (const k of ['releaseBehind', 'releaseBehindUnknown']) {
      expect(l10n.lost.confirm[k]).not.toContain('had not been tested');
    }
    expect(l10n.lost.confirm.releaseBehindUnknown).toContain('upgrade the new machines again');
  });

  it('every phase the controller writes still has a text', () => {
    for (const p of ['Validating', 'Arming', 'Restoring', 'Verifying']) {
      expect(typeof l10n.phase[p]).toBe('string');
    }
    for (const p of ['Validating', 'Rebuilding', 'Verifying']) {
      expect(typeof l10n.rebuildPhase[p]).toBe('string');
    }
  });
});
