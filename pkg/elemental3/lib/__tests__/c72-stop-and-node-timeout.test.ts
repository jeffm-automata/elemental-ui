/**
 * C72 (extension 0.7.29):
 *  1. Stop of a batch shows at once (L75 observation 2): the waiting members show "Stopping…" from the click, and Stop
 *     reads only the records again, not the Releases (L75: Stop waited 18.6 s for a slow Release read before it wrote).
 *  2. A Kubernetes phase that failed because a node kept it waiting longer than the Release's time limit (Lifecycle
 *     Manager 0.3.1-e3p.39, C71) gets the one-click "Try again" of the cluster page, and its own reason in the batch
 *     column. With an older Lifecycle Manager (no such failure) nothing changes.
 *  3. (optional of the task) The upgrade options set spec.kubernetesNodeTimeout when the cluster's Lifecycle Manager has it.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  BatchIO, BatchRecord, MemberView, ReadOptions, laterState, memberStatus, newBatch, parseRecord, planStep, recordText, shownPhase, stopBatch
} from '../batch';
import {
  DEFAULT_ROLLOUT, NODE_TIMEOUT_MARK, RETRY_ANNOTATION, ReleaseRef, durationMinutes, nodeTimeoutOf, retryPatch, rolloutOf, rolloutProblems, rolloutSpec,
  upgradeFailure
} from '../release';
import { NODE_TIMEOUT_LCM, lcmHasNodeTimeout } from '../components';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const l10n: any = (yaml.load(read('l10n', 'en-us.yaml')) as any).elemental3;
const list = read('pages', 'ClusterList.vue');
const detail = read('pages', 'ClusterDetail.vue');

const REG = 'registry.example/e3p/rke2-manifest';
const T0 = Date.parse('2026-12-28T20:00:00Z');
const ref = (version: string, registry = REG): ReleaseRef => ({ registry, version });

/** The Lifecycle Manager's text at the limit, as internal/upgrade/reconcilers/kubernetes_wait.go (C71, 27174c2) writes it */
function limitMessage(nodes: string[], limit = '10m0s'): string {
  return `The Kubernetes phase waited longer than its limit of ${ limit } (kubernetesNodeTimeout) for: ${ nodes.join('; ') }. ` +
    'Nothing else is upgraded while it has failed, and the node is left as it is. ' +
    'What to do: repair the node (for example start the RKE2 service on it, rke2-server or rke2-agent) or remove it from the cluster; ' +
    `the phase then goes on by itself. To wait another ${ limit }, request a retry (annotation lifecycle.suse.com/retry-requested of the Release, any new value)`;
}

const done = (type: string) => ({
  type, status: 'True', reason: 'Succeeded', message: ''
});

/** A Release of the upgrade 1.0.0 -> 1.1.0 with these conditions */
function release(conditions: any[], opts: { applied?: string; annotations?: Record<string, string> } = {}): any {
  return {
    metadata: {
      name: 'c1-release', generation: 2, annotations: opts.annotations || {}
    },
    spec:   { version: '1.1.0', registry: REG },
    status: {
      observedGeneration: 2, version: opts.applied || '1.0.0', conditions, progress: { percent: 80 }
    },
  };
}

/** The Release when the Kubernetes phase failed at its limit (C71): KubernetesUpgraded and Applied Failed */
function limitReached(nodes = ['w1 (not ready; waited for since 2026-12-28T05:35:42Z)'], limit = '10m0s'): any {
  const message = limitMessage(nodes, limit);

  return release([done('LCMUpgraded'), done('OSUpgraded'), {
    type: 'KubernetesUpgraded', status: 'False', reason: 'Failed', message
  }, {
    type: 'Applied', status: 'False', reason: 'Failed', message
  }]);
}

function inProgress(): any {
  return release([done('LCMUpgraded'), done('OSUpgraded'), {
    type: 'KubernetesUpgraded', status: 'False', reason: 'InProgress', message: 'Waiting for them to be ready and schedulable: w1 (not ready)'
  }, {
    type: 'Applied', status: 'False', reason: 'InProgress', message: ''
  }]);
}

function applied(): any {
  return release([done('LCMUpgraded'), done('OSUpgraded'), done('KubernetesUpgraded'), done('HelmChartsUpgraded'), {
    type: 'Applied', status: 'True', reason: 'Applied', message: ''
  }], { applied: '1.1.0' });
}

const batch = newBatch(['ns/c1', 'ns/c2', 'ns/c3'], ref('1.1.0'), 1, 'stop', T0, 'b1');
const startedRec = (r: BatchRecord): BatchRecord => ({
  ...r, state: 'started', startedAt: new Date(T0).toISOString()
});

describe('1. Stop shows at once and does not wait for Release reads (L75 obs. 2)', () => {
  /** Members on simulated Clusters; reading a Release takes `releaseMs` (the L75 test held them 20 s) */
  function sim(records: BatchRecord[]) {
    const raw = new Map(records.map((r, i) => [`ns/c${ i + 1 }`, recordText(r)]));
    const reads: (ReadOptions | undefined)[] = [];
    let releaseReads = 0;
    const io: BatchIO = {
      owner: 'p1',
      now:   () => T0 + 60000,
      read:  async(opts?: ReadOptions) => {
        reads.push(opts);
        const withReleases = opts?.releases !== false;

        if (withReleases) {
          releaseReads += raw.size;
        }

        return [...raw.entries()].map(([key, text]) => ({
          key, raw: text, record: parseRecord(text) as BatchRecord, release: withReleases ? release([]) : undefined
        } as MemberView));
      },
      swapRecord: async(key, was, next) => {
        if (raw.get(key) !== was) {
          return false;
        }
        raw.set(key, recordText(next));

        return true;
      },
      swapLease: async() => true,
      start:     async() => undefined,
    };

    return {
      io, raw, reads, releaseReads: () => releaseReads
    };
  }

  it('reads the records only: no Release is read, so a slow cluster cannot hold Stop back', async() => {
    const s = sim([startedRec(batch[0].record), batch[1].record, batch[2].record]);
    const stopped = await stopBatch(s.io);

    expect(s.reads).toEqual([{ releases: false }]);
    expect(s.releaseReads()).toBe(0);
    expect(stopped).toEqual(['ns/c2', 'ns/c3']);
    expect(parseRecord(s.raw.get('ns/c2') as string)).toMatchObject({ state: 'stopped', reason: 'byUser' });
    // The started member goes on: the Lifecycle Manager finishes it
    expect(parseRecord(s.raw.get('ns/c1') as string)?.state).toBe('started');
  });

  it('still reads the records before it writes: a member another page started meanwhile is not stopped', async() => {
    const s = sim([startedRec(batch[0].record), batch[1].record, batch[2].record]);
    const staleIo: BatchIO = {
      ...s.io,
      // Another page's step starts c2 between this page's read and its write: the tested patch then refuses
      swapRecord: async(key, was, next) => {
        if (key === 'ns/c2') {
          s.raw.set('ns/c2', recordText(startedRec(batch[1].record)));
        }

        return s.io.swapRecord(key, was, next);
      },
    };
    const stopped = await stopBatch(staleIo);

    expect(stopped).toEqual(['ns/c3']);
    expect(parseRecord(s.raw.get('ns/c2') as string)?.state).toBe('started');
  });

  it('a waiting member shows "Stopping…" while the stop is written; others show what they are', () => {
    const st = (record: BatchRecord, rel: any = undefined) => memberStatus({
      key: 'ns/c1', record, raw: recordText(record), release: rel
    }, T0 + 60000);

    expect(shownPhase(st(batch[1].record), true)).toBe('stopping');
    expect(shownPhase(st(batch[1].record), false)).toBe('queued');
    expect(shownPhase(st(startedRec(batch[0].record), inProgress()), true)).toBe('running');
    expect(shownPhase(st({
      ...batch[1].record, state: 'stopped', reason: 'byUser'
    }), true)).toBe('stopped');
  });

  it('the page sets the flag before Stop reads, removes it after the writes or the failure, and then reads the list', () => {
    const stop = list.slice(list.indexOf('    async stop(id) {'), list.indexOf('    /** Removes a finished batch'));
    const flag = stop.indexOf('this.stopping = { ...this.stopping, [id]: true };');
    const call = stop.indexOf('await stopBatch(this.batchIO(id));');
    const error = stop.indexOf("this.batchError = this.t('elemental3.batch.stepFailed'");
    const unflag = stop.indexOf('this.stopping = rest;');
    const load = stop.indexOf('await this.load();');

    expect(flag).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(flag);
    expect(error).toBeGreaterThan(call);
    expect(unflag).toBeGreaterThan(error);
    expect(load).toBeGreaterThan(unflag);
    // A second click while it runs does nothing
    expect(stop).toContain('if (this.stopping[id]) {');
  });

  it('the list reads the Releases of the members only when asked to, and the cell and the button show the stopping', () => {
    expect(list).toContain('read:  async(opts = {}) => {');
    expect(list).toContain('const withReleases = opts.releases !== false;');
    expect(list).toContain('if (withReleases && r.rancher && r.rancherReady) {');
    expect(list).toContain('shownPhase(st, !!this.stopping[r.batch.id])');
    expect(list).toContain(':disabled="!!stopping[b.id]"');
    expect(list).toContain("t(stopping[b.id] ? 'elemental3.batch.stopping' : 'elemental3.batch.stop')");
    expect(l10n.batch.stopping).toBe('Stopping…');
    expect(l10n.batch.phase.stopping).toContain('Stopping…');
    expect(l10n.batch.phase.stopping).toContain('{version}');
  });
});

describe('2. a Kubernetes phase that failed at its time limit (C71)', () => {
  it('reads the limit and the nodes from the Lifecycle Manager\'s message', () => {
    expect(nodeTimeoutOf(limitMessage(['w1 (not ready; waited for since 2026-12-28T05:35:42Z)']))).toEqual({ limit: '10m0s', nodes: ['w1'] });
    // A node an upgrade job waits for (case 3 of C71), and two nodes
    expect(nodeTimeoutOf(limitMessage([
      'cp-1 (not ready, its upgrade job of plan elemental-kubernetes-cp waits for it; waited for since 2026-12-28T05:35:42Z)',
      'w2 (cordoned; waited for since 2026-12-28T05:36:12Z)',
    ], '15m0s'))).toEqual({ limit: '15m0s', nodes: ['cp-1', 'w2'] });
    expect(nodeTimeoutOf('Plan elemental-kubernetes-worker failed: boom. Giving up after 3 retries')).toBeNull();
    expect(nodeTimeoutOf('')).toBeNull();
    expect(NODE_TIMEOUT_MARK).toBe('(kubernetesNodeTimeout)');
  });

  it('upgradeFailure names it, with no "gave up" and no OS retry; other failures and older Lifecycle Managers are unchanged', () => {
    const f = upgradeFailure(limitReached());

    expect(f).toMatchObject({
      failed: true, gaveUp: false, retrying: false, phases: ['KubernetesUpgraded'], nodes: [], nodeTimeout: { limit: '10m0s', nodes: ['w1'] }
    });
    expect(f.message).toContain('w1 (not ready');

    // An older Lifecycle Manager never fails this phase for a waiting node: it stays In progress (L68, L69)
    expect(upgradeFailure(inProgress())).toMatchObject({ failed: false, nodeTimeout: null });
    // A given-up Kubernetes plan: the old Retry, not this
    const gaveUp = release([{
      type: 'KubernetesUpgraded', status: 'False', reason: 'Failed', message: 'Plan elemental-kubernetes-worker failed: boom. Still cordoned: w2. Giving up after 3 retries'
    }]);

    expect(upgradeFailure(gaveUp)).toMatchObject({ gaveUp: true, nodeTimeout: null });
    // The mark in another phase's message does not count
    const os = release([{
      type: 'OSUpgraded', status: 'False', reason: 'Failed', message: limitMessage(['w1 (x)'])
    }]);

    expect(upgradeFailure(os).nodeTimeout).toBeNull();
  });

  it('"Try again" writes the retry annotation, the same one write as after an OS fallback', () => {
    expect(retryPatch(new Date('2026-12-28T20:10:00.500Z'))).toStrictEqual({ metadata: { annotations: { [RETRY_ANNOTATION]: '2026-12-28T20:10:00Z' } } });
    const box = detail.slice(detail.indexOf('data-testid="elemental3-upgrade-node-timeout-retry-box"') - 80, detail.indexOf('data-testid="elemental3-upgrade-retry"'));

    expect(box).toContain('v-if="failure.nodeTimeout"');
    expect(box).toContain('data-testid="elemental3-upgrade-node-timeout-retry"');
    expect(box).toContain('@click="retryUpgrade"');
    expect(box).toContain(':disabled="!!busy"');
    const retry = detail.slice(detail.indexOf('    async retryUpgrade() {'), detail.indexOf('    /** Whether a control plane machine may be replaced now'));

    expect(retry).toContain("await this.workload('patch'");
    expect(retry).toContain("retryPatch(), 'application/merge-patch+json');");
  });

  it('the page says what a retry does here and that the upgrade goes on by itself, and drops the OS retry note', () => {
    const note = l10n.failure.nodeTimeoutNote;

    expect(note).toContain('goes on by itself');
    expect(note).toContain('the full limit of {limit} once more');
    expect(note).toContain('The retry itself restarts, cordons, drains or upgrades no node');
    expect(l10n.failure.nodeTimeoutRetry).toBe('Try again');
    expect(l10n.failure.nodeTimeout).toContain('{limit}');
    expect(l10n.failure.nodeTimeout).toContain('{nodes}');
    // The banner of this failure, and the OS note ("retries a failed node three times") not shown with it
    expect(detail).toContain(":label=\"t('elemental3.failure.nodeTimeout', { limit: failure.nodeTimeout.limit || '?', nodes: failure.nodeTimeout.nodes.join(', ') || '?', count: failure.nodeTimeout.nodes.length }, true)\"");
    expect(detail).toContain('v-else-if="!failure.nodeTimeout && (!chartFix || !chartFix.upgrade)"');
  });

  it('the batch column records it with its own reason, the way other failures are recorded', () => {
    const rec = startedRec(batch[0].record);
    const m = {
      key: 'ns/c1', record: rec, raw: recordText(rec), release: limitReached()
    };

    expect(memberStatus(m, T0 + 60000)).toMatchObject({
      phase: 'failed', reason: 'kubernetesNodeTimeout', terminal: true
    });
    const plan = planStep([m], T0 + 60000);

    expect(plan.persist[0].next).toMatchObject({ state: 'failed', reason: 'kubernetesNodeTimeout' });
    expect(plan.persist[0].next.detail).toContain('(kubernetesNodeTimeout)');
    expect(l10n.batch.reason.kubernetesNodeTimeout).toContain('{detail}');
    expect(l10n.batch.reason.kubernetesNodeTimeout).toContain('"Try again" is on the cluster page');

    // Any other failure stays upgradeFailed
    const other = release([{
      type: 'OSUpgraded', status: 'False', reason: 'Failed', message: 'boom'
    }, {
      type: 'Applied', status: 'False', reason: 'Failed', message: 'boom'
    }]);

    expect(memberStatus({ ...m, release: other }, T0 + 60000).reason).toBe('upgradeFailed');
  });

  it('a recorded failure says when the upgrade has gone on since (after Try again, or by itself)', () => {
    const failed: BatchRecord = {
      ...startedRec(batch[0].record), state: 'failed', reason: 'kubernetesNodeTimeout', detail: 'x', endedAt: new Date(T0).toISOString()
    };
    const m = (rel: any, record = failed): MemberView => ({
      key: 'ns/c1', record, raw: recordText(record), release: rel
    });

    expect(laterState(m(limitReached()))).toBe('');
    expect(laterState(m(inProgress()))).toBe('running');
    expect(laterState(m(applied()))).toBe('applied');
    expect(laterState(m(undefined))).toBe('');
    // Another release written since: not this batch's upgrade any more
    expect(laterState(m({ ...applied(), spec: { version: '1.2.0', registry: REG } }))).toBe('');
    // Failures of the queue itself are not followed
    expect(laterState(m(applied(), { ...failed, reason: 'notWritten' }))).toBe('');
    expect(laterState(m(applied(), { ...failed, reason: 'upgradeFailed' }))).toBe('applied');
    expect(l10n.batch.later.running).toContain('{version}');
    expect(l10n.batch.later.applied).toContain('{version}');
    expect(list).toContain('const later = laterState({');
  });
});

describe('3. the time limit in the upgrade options (optional part)', () => {
  it('knows which Lifecycle Manager has the field', () => {
    expect(NODE_TIMEOUT_LCM).toBe('0.3.1-e3p.39');
    expect(lcmHasNodeTimeout('0.3.1-e3p.39')).toBe('yes');
    expect(lcmHasNodeTimeout('v0.3.1-e3p.40')).toBe('yes');
    expect(lcmHasNodeTimeout('0.3.1-e3p.38')).toBe('no');
    expect(lcmHasNodeTimeout('0.3.1')).toBe('no');
    expect(lcmHasNodeTimeout('')).toBe('unknown');
    expect(lcmHasNodeTimeout('0.4.0')).toBe('unknown');
  });

  it('reads Go durations as whole minutes', () => {
    expect(durationMinutes('15m0s')).toBe(15);
    expect(durationMinutes('20m')).toBe(20);
    expect(durationMinutes('1h0m0s')).toBe(60);
    expect(durationMinutes('0s')).toBe(0);
    expect(durationMinutes('1m30s')).toBeUndefined();
    expect(durationMinutes('')).toBeUndefined();
    expect(durationMinutes(undefined)).toBeUndefined();
  });

  it('writes the field only when stated: a Release of an older Lifecycle Manager never gets it', () => {
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT })).toEqual({});
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, kubernetesNodeTimeoutMinutes: '' })).toEqual({});
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, kubernetesNodeTimeoutMinutes: 15 })).toEqual({ kubernetesNodeTimeout: '15m' });
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, kubernetesNodeTimeoutMinutes: 0 })).toEqual({});
    // Set back to none on a Release that has it: removed (merge patch null)
    const had = { spec: { kubernetesNodeTimeout: '15m0s' } };

    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, kubernetesNodeTimeoutMinutes: 0 }, had)).toEqual({ kubernetesNodeTimeout: null });
    // Not stated: the Release's value is left as it is
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT }, had)).toEqual({});
  });

  it('takes the value over from the Release, and checks the range of the webhook (0, or 1 min to 24 h)', () => {
    expect(rolloutOf({ spec: { kubernetesNodeTimeout: '15m0s' } }).kubernetesNodeTimeoutMinutes).toBe(15);
    expect('kubernetesNodeTimeoutMinutes' in rolloutOf({ spec: {} })).toBe(false);
    const codes = (n: any) => rolloutProblems({ ...DEFAULT_ROLLOUT, kubernetesNodeTimeoutMinutes: n }, 0, 0).map((p) => `${ p.field }:${ p.code }`);

    expect(codes(0)).toEqual([]);
    expect(codes(1)).toEqual([]);
    expect(codes(1440)).toEqual([]);
    expect(codes('')).toEqual([]);
    expect(codes(1441)).toEqual(['kubernetesNodeTimeoutMinutes:rangeOrOff']);
    expect(codes(-1)).toEqual(['kubernetesNodeTimeoutMinutes:rangeOrOff']);
    expect(codes(2.5)).toEqual(['kubernetesNodeTimeoutMinutes:rangeOrOff']);
    expect(l10n.rollout.problem.rangeOrOff).toContain('0 (no limit)');
    expect(l10n.rollout.kubernetesNodeTimeoutMinutes).toBeTruthy();
  });

  it('the page offers the field only when the cluster\'s Lifecycle Manager has it', () => {
    expect(detail).toContain("return lcmHasNodeTimeout(this.lcmChartVersion) === 'yes';");
    const field = detail.slice(detail.indexOf('data-testid="elemental3-rollout-node-timeout-label"') - 80, detail.indexOf('data-testid="elemental3-rollout-node-timeout"'));

    expect(field).toContain('v-if="lcmNodeTimeout"');
    expect(field).toContain('v-model.number="rollout.kubernetesNodeTimeoutMinutes"');
    expect(l10n.rollout.nodeTimeoutNote).toContain('{lcm}');
  });
});
