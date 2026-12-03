import {
  PICKUP_SECONDS, RESTORE_API, RESTORE_PHASES, RestoreFacts, confirmed, controlPlaneHealth, durationText, failureOutcome, lastUpgradeTime, notPickedUp,
  restoreBlock, restoreHidden, restoreName, restoreRequest, restoreViews, rolloutRunning, rowBlock, runningRestore, secondsBetween, serversNotReady
} from '../restore';
import { snapshotRows } from '../manage';

// What the restore controller really wrote (see the comment in the file)
const lab = require('./restore-objects.json').items;
const byName = (n: string) => lab.find((o: any) => o.metadata.name === n);

describe('the restore request', () => {
  it('is one EtcdRestore object in the namespace of the cluster, with the source of the row that was clicked', () => {
    const file = restoreRequest('demo', 'ns', { name: 'on-demand-demo-cp-a-1796120000', s3: false }, 'abc123');

    expect(file).toStrictEqual({
      apiVersion: 'etcdrestore.e3p.io/v1alpha1',
      kind:       'EtcdRestore',
      metadata:   {
        name: 'demo-restore-abc123', namespace: 'ns', labels: { 'elemental.suse.com/created-by': 'elemental3-ui' }
      },
      spec: {
        clusterName: 'demo', snapshotName: 'on-demand-demo-cp-a-1796120000', source: 'local'
      },
    });
    expect(restoreRequest('demo', 'ns', { name: 'etcd-snapshot-demo-cp-a-1796120000', s3: true }, 'abc123').spec.source).toBe('s3');
    expect(`${ RESTORE_API.resource }.${ RESTORE_API.group }/${ RESTORE_API.version }`).toBe('etcdrestores.etcdrestore.e3p.io/v1alpha1');
  });

  it('has only the fields the backend proven by RESTORE knows', () => {
    expect(Object.keys(restoreRequest('demo', 'ns', { name: 'a', s3: true }, 'x').spec).sort()).toStrictEqual(['clusterName', 'snapshotName', 'source']);
  });

  it('refuses a name that is not a plain snapshot name', () => {
    expect(() => restoreRequest('demo', 'ns', { name: 'a; rm -rf /', s3: false }, 'x')).toThrow('not a snapshot name');
    expect(() => restoreRequest('demo', 'ns', { name: '', s3: false }, 'x')).toThrow();
  });

  it('names the object within 63 characters, as a DNS label', () => {
    const long = restoreName('c'.repeat(63), 'mgx1abcd');

    expect(long).toHaveLength(63);
    expect(long.endsWith('-restore-mgx1abcd')).toBe(true);
    expect(restoreName('demo-', 'A_b')).toBe('demo-restore-ab');
    expect(restoreName(`${ 'c'.repeat(45) }-x`, 'mgx1abcd')).toMatch(/^c+-restore-mgx1abcd$/);
  });

  it('is confirmed only by the exact name of the cluster', () => {
    expect(confirmed('demo', 'demo')).toBe(true);
    expect(confirmed(' demo ', 'demo')).toBe(true);
    expect(['', 'Demo', 'dem', 'demo2', 'yes'].some((t) => confirmed(t, 'demo'))).toBe(false);
    expect(confirmed('', '')).toBe(false);
  });
});

describe('what the page shows of a restore (objects written by the controller in the lab)', () => {
  const views = restoreViews(lab, 'e3p-restore-c1');

  it('lists the restores of the cluster, newest first, and not those of another cluster', () => {
    expect(views.map((v) => v.name)).toStrictEqual(['e3p-restore-f2b', 'e3p-restore-f3c', 'e3p-restore-b1', 'e3p-restore-f1']);
    expect(restoreViews(lab, 'other')).toStrictEqual([]);
    expect(restoreViews(null, 'e3p-restore-c1')).toStrictEqual([]);
    expect(runningRestore(views)).toBeUndefined();
  });

  it('shows a success with the message, the source as resolved and every server', () => {
    const v = restoreViews([byName('e3p-restore-b1')], 'e3p-restore-c1')[0];

    expect(v.state).toBe('succeeded');
    expect(v.outcome).toBe('');
    expect(v.source).toBe('s3');
    expect(v.message).toBe('restored from on-demand-e3p-restore-c1-cp-d48hj-1796213326 (s3); 4 nodes Ready');
    expect(v.servers.map((s) => `${ s.role }:${ s.state }`)).toStrictEqual(['joiner:ok', 'init:ok', 'joiner:ok']);
    expect(v.agents).toHaveLength(1);
    expect(v.steps).toStrictEqual([]);
    expect(durationText(secondsBetween(v.requested, v.completed))).toBe('9 min 3 s');
  });

  it('a failure before anything was stopped says that nothing was changed, with the real error', () => {
    const name = restoreViews([byName('e3p-restore-f1')], 'e3p-restore-c1')[0];
    const s3 = restoreViews([byName('e3p-restore-f3c')], 'e3p-restore-c1')[0];

    expect(name.state).toBe('failed');
    expect(name.outcome).toBe('unchanged');
    expect(name.message).toContain('the cluster lists no snapshot named "on-demand-does-not-exist-123"');
    expect(name.started).toBe('');
    expect(s3.outcome).toBe('unchanged');
    expect(s3.message).toContain('connect: connection refused');
  });

  it('a failure after the servers were stopped says that the old data is back, with the error of RKE2 and the node that reported it', () => {
    const v = restoreViews([byName('e3p-restore-f2b')], 'e3p-restore-c1')[0];

    expect(v.state).toBe('failed');
    expect(v.outcome).toBe('dataFromBefore');
    expect(v.message).toContain('snapshot missing hash but --skip-hash-check=false');
    expect(v.started).not.toBe('');
    expect(v.servers.filter((s) => s.state === 'failed').map((s) => s.role)).toContain('init');
  });

  it('does not claim the old data is back when the backend does not say so', () => {
    expect(failureOutcome('etcd was restored from x, but not every server came back: n1: failed: timeout')).toBe('restoredIncomplete');
    expect(failureOutcome('etcd was restored from x, but after 15m0s: node n2 is not Ready')).toBe('restoredIncomplete');
    expect(failureOutcome('no result within 40m0s; last seen: nothing.')).toBe('unknown');
    expect(failureOutcome('')).toBe('unknown');
  });

  it('shows the steps of a running restore from the phase', () => {
    const obj = (phase?: string, extra: any = {}) => ({
      metadata: { name: 'r1', creationTimestamp: '2026-12-02T12:00:00Z' },
      spec:     {
        clusterName: 'demo', snapshotName: 's1', source: 'local'
      },
      ...(phase === undefined ? {} : { status: { phase, ...extra } })
    });
    const steps = (o: any) => restoreViews([o], 'demo')[0].steps.map((s) => `${ s.phase }:${ s.state }`);

    expect(restoreViews([obj()], 'demo')[0].state).toBe('requested');
    expect(steps(obj())).toStrictEqual(['Validating:waiting', 'Arming:waiting', 'Restoring:waiting', 'Verifying:waiting']);
    expect(steps(obj('Validating'))).toStrictEqual(['Validating:active', 'Arming:waiting', 'Restoring:waiting', 'Verifying:waiting']);
    expect(steps(obj('Restoring'))).toStrictEqual(['Validating:done', 'Arming:done', 'Restoring:active', 'Verifying:waiting']);
    expect(steps(obj('Verifying'))).toStrictEqual(['Validating:done', 'Arming:done', 'Restoring:done', 'Verifying:active']);
    expect(RESTORE_PHASES).toStrictEqual(['Validating', 'Arming', 'Restoring', 'Verifying']);

    const running = restoreViews([obj('Restoring', {
      message: 'the servers stop',
      servers: [{ name: 'a', role: 'init' }, {
        name: 'b', role: 'joiner', result: 'ok'
      }, {
        name: 'c', role: 'joiner', result: 'failed: x'
      }]
    })], 'demo')[0];

    expect(running.state).toBe('running');
    expect(running.source).toBe('local');
    expect(running.servers.map((s) => s.state)).toStrictEqual(['waiting', 'ok', 'failed']);
    expect(runningRestore([running])).toBe(running);
  });

  it('shows a phase it does not know as it is, as the running step', () => {
    const v = restoreViews([{
      metadata: { name: 'r1' }, spec: { clusterName: 'demo' }, status: { phase: 'Compacting', message: 'm' }
    }], 'demo')[0];

    // (0.7.4 used "Rebuilding" here; since 0.7.5 the page knows that phase, see restore-lost.test.ts)
    expect(v.state).toBe('running');
    expect(v.steps[v.steps.length - 1]).toStrictEqual({ phase: 'Compacting', state: 'active' });
    expect(v.steps.slice(0, 4).every((s) => s.state === 'waiting')).toBe(true);
  });

  it('reports a request the controller never answered', () => {
    const v = restoreViews([{ metadata: { name: 'r1', creationTimestamp: '2026-12-02T12:00:00Z' }, spec: { clusterName: 'demo' } }], 'demo')[0];
    const t0 = Date.parse('2026-12-02T12:00:00Z');

    expect(notPickedUp(v, t0 + (PICKUP_SECONDS - 1) * 1000)).toBe(false);
    expect(notPickedUp(v, t0 + (PICKUP_SECONDS + 1) * 1000)).toBe(true);
    expect(notPickedUp({
      ...v, state: 'running', phase: 'Validating'
    }, t0 + 3600000)).toBe(false);
    expect(notPickedUp(undefined)).toBe(false);
  });

  it('formats durations', () => {
    expect(durationText(442)).toBe('7 min 22 s');
    expect(durationText(26)).toBe('26 s');
    expect(durationText(null)).toBe('');
    expect(secondsBetween('', '2026-12-02T12:00:00Z')).toBeNull();
  });
});

describe('when a restore is offered', () => {
  const ok: RestoreFacts = {
    api:            'served',
    canCreate:      true,
    restoreRunning: false,
    reachable:      true,
    health:         {
      total: 3, healthy: 3, initialized: true, lost: false
    },
    serversNotReady:    [],
    paused:             false,
    upgradeRunning:     false,
    configuring:        false,
    rollout:            '',
    snapshotJobRunning: false
  };
  const block = (f: Partial<RestoreFacts>) => restoreBlock({ ...ok, ...f });

  it('is offered when nothing speaks against it', () => {
    expect(restoreBlock(ok)).toBe('');
  });

  it('is hidden, with a reason, when the controller or the right is missing', () => {
    expect(block({ api: 'absent' })).toBe('noController');
    expect(block({ api: 'denied' })).toBe('noRight');
    expect(block({ canCreate: false })).toBe('noRight');
    expect(['noController', 'noRight', 'unknown'].every((b: any) => restoreHidden(b))).toBe(true);
    // The missing controller is named even when the right is missing too
    expect(block({ api: 'absent', canCreate: false })).toBe('noController');
  });

  it('is not shown before the page knows', () => {
    expect(block({ api: undefined })).toBe('unknown');
    expect(block({ canCreate: undefined })).toBe('unknown');
    expect(block({ canCreate: null })).toBe('unknown');
  });

  it('is disabled, not hidden, for a reason that passes', () => {
    expect(block({ restoreRunning: true })).toBe('restoreRunning');
    expect(block({ reachable: false })).toBe('notReachable');
    expect(block({ serversNotReady: null })).toBe('notReachable');
    expect(block({ serversNotReady: ['cp-b'] })).toBe('serversNotReady');
    expect(block({ paused: true })).toBe('paused');
    expect(block({ upgradeRunning: true })).toBe('upgradeRunning');
    expect(block({ upgradeRunning: true, configuring: true })).toBe('configuring');
    expect(block({ rollout: 'RKE2ControlPlane demo-cp' })).toBe('rollout');
    expect(block({ snapshotJobRunning: true })).toBe('snapshotJob');
    expect(['restoreRunning', 'notReachable', 'serversNotReady', 'paused', 'upgradeRunning', 'configuring', 'rollout', 'snapshotJob', 'controlPlaneLost', ''].some((b: any) => restoreHidden(b))).toBe(false);
  });

  it('names the running restore before anything else about the cluster, and a lost control plane before an unreachable API', () => {
    expect(block({
      restoreRunning: true, reachable: false, paused: true, serversNotReady: null
    })).toBe('restoreRunning');
    expect(block({
      reachable:       false,
      serversNotReady: null,
      health:          {
        total: 3, healthy: 0, initialized: true, lost: true
      }
    })).toBe('controlPlaneLost');
  });
});

describe('control plane health', () => {
  const machine = (name: string, cp: boolean, phase = 'Running', healthy = 'True', extra: any = {}) => ({
    metadata: {
      name, labels: cp ? { 'cluster.x-k8s.io/control-plane': '' } : {}, ...extra
    },
    status: { phase, conditions: [{ type: 'NodeHealthy', status: healthy }] }
  });
  const cp = { status: { initialization: { controlPlaneInitialized: true } } };

  it('counts control plane machines that run with a healthy node', () => {
    expect(controlPlaneHealth([machine('a', true), machine('b', true, 'Provisioned', 'Unknown'), machine('c', true), machine('w', false)], cp)).toStrictEqual({
      total: 3, healthy: 2, initialized: true, lost: false
    });
  });

  it('calls the control plane lost when none is healthy and it was initialized once', () => {
    expect(controlPlaneHealth([machine('a', true, 'Running', 'Unknown'), machine('b', true, 'Failed', 'False'), machine('w', false)], cp)?.lost).toBe(true);
    expect(controlPlaneHealth([machine('a', true, 'Running', 'True', { deletionTimestamp: 'x' })], cp)?.lost).toBe(true);
    expect(controlPlaneHealth([], cp)?.lost).toBe(true);
    expect(controlPlaneHealth([], { status: { conditions: [{ type: 'Initialized', status: 'True' }] } })?.lost).toBe(true);
  });

  it('does not call a cluster that is still being created lost, nor one whose machines it cannot read', () => {
    expect(controlPlaneHealth([machine('a', true, 'Provisioning', 'Unknown')], { status: {} })?.lost).toBe(false);
    expect(controlPlaneHealth(null, cp)).toBeNull();
  });

  it('finds server nodes that are not Ready', () => {
    const node = (name: string, labels: any, ready: string) => ({ metadata: { name, labels }, status: { conditions: [{ type: 'Ready', status: ready }] } });

    expect(serversNotReady([node('a', { 'node-role.kubernetes.io/etcd': 'true' }, 'True'), node('b', { 'node-role.kubernetes.io/control-plane': 'true' }, 'Unknown'), node('w', {}, 'False')])).toStrictEqual(['b']);
    expect(serversNotReady([])).toStrictEqual([]);
    expect(serversNotReady(null)).toBeNull();
  });
});

describe('a rollout', () => {
  const pool = (kind: string, name: string, want: number, st: any) => ({
    kind, metadata: { name }, spec: { replicas: want }, status: st
  });
  const m = (name: string, phase = 'Running', extra: any = {}) => ({ metadata: { name, ...extra }, status: { phase } });
  const steady = {
    replicas: 3, readyReplicas: 3, upToDateReplicas: 3
  };

  it('is not seen on a steady cluster', () => {
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, steady), [pool('MachineDeployment', 'md', 1, {
      replicas: 1, readyReplicas: 1, upToDateReplicas: 1
    })], [m('a'), m('b')])).toBe('');
    // A pool object that does not state the up-to-date count is judged by the other two
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, { replicas: 3, readyReplicas: 3 }), [], [])).toBe('');
    expect(rolloutRunning(null, null, null)).toBe('');
  });

  it('is seen on the pool objects and on the machines', () => {
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, { ...steady, replicas: 4 }), [], [])).toBe('RKE2ControlPlane cp');
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, { ...steady, readyReplicas: 2 }), [], [])).toBe('RKE2ControlPlane cp');
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, { ...steady, upToDateReplicas: 1 }), [], [])).toBe('RKE2ControlPlane cp');
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, steady), [pool('MachineDeployment', 'md', 2, {
      replicas: 2, readyReplicas: 1, updatedReplicas: 2
    })], [])).toBe('MachineDeployment md');
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, steady), [], [m('a'), m('b', 'Provisioning')])).toBe('Machine b');
    expect(rolloutRunning(pool('RKE2ControlPlane', 'cp', 3, steady), [], [m('a', 'Running', { deletionTimestamp: '2026-12-02T12:00:00Z' })])).toBe('Machine a');
  });
});

describe('which snapshots can be restored', () => {
  const file = (name: string, node: string, s3: boolean, created: string, extra: any = {}) => snapshotRows([{
    metadata: { name },
    spec:     {
      snapshotName: name, nodeName: node, location: s3 ? `s3://b/${ name }` : `file:///x/${ name }`, ...(s3 ? { s3: {} } : {})
    },
    status: {
      creationTime: created, readyToUse: true, ...extra
    }
  }])[0];

  it('offers a file on a present node and an object in the bucket', () => {
    expect(rowBlock(file('on-demand-a-1', 'cp-a', false, '2026-12-02T12:00:00Z'), ['cp-a', 'cp-b'], '')).toBe('');
    expect(rowBlock(file('on-demand-a-1', 'gone', true, '2026-12-02T12:00:00Z'), ['cp-a'], '')).toBe('');
  });

  it('does not offer a file whose node is gone, a snapshot that is not usable, or a name that cannot be passed on', () => {
    expect(rowBlock(file('on-demand-a-1', 'gone', false, '2026-12-02T12:00:00Z'), ['cp-a'], '')).toBe('nodeGone');
    expect(rowBlock(file('on-demand-a-1', 'cp-a', false, '2026-12-02T12:00:00Z', { readyToUse: false }), ['cp-a'], '')).toBe('notReady');
    expect(rowBlock(file('on-demand-a-1', 'cp-a', false, '2026-12-02T12:00:00Z', { error: { message: 'upload failed' } }), ['cp-a'], '')).toBe('notReady');
    expect(rowBlock(file('bad name;x', 'cp-a', false, '2026-12-02T12:00:00Z'), ['cp-a'], '')).toBe('badName');
    // The nodes are not known: the controller decides
    expect(rowBlock(file('on-demand-a-1', 'gone', false, '2026-12-02T12:00:00Z'), null, '')).toBe('');
  });

  it('does not offer a snapshot from before the last upgrade', () => {
    expect(rowBlock(file('etcd-snapshot-a-1', 'cp-a', false, '2026-12-02T11:59:59Z'), ['cp-a'], '2026-12-02T12:00:00Z')).toBe('beforeUpgrade');
    expect(rowBlock(file('etcd-snapshot-a-1', 'cp-a', true, '2026-12-02T11:59:59Z'), ['cp-a'], '2026-12-02T12:00:00Z')).toBe('beforeUpgrade');
    expect(rowBlock(file('etcd-snapshot-a-1', 'cp-a', false, '2026-12-02T12:00:01Z'), ['cp-a'], '2026-12-02T12:00:00Z')).toBe('');
  });

  it('takes the time of the last upgrade from the Release', () => {
    const c = (type: string, reason: string, t: string) => ({
      type, status: 'True', reason, lastTransitionTime: t
    });

    expect(lastUpgradeTime(null)).toBe('');
    expect(lastUpgradeTime({ metadata: { creationTimestamp: '2026-12-02T10:00:00Z' }, status: { conditions: [c('OSUpgraded', 'Succeeded', '2026-12-02T10:20:00Z'), c('KubernetesUpgraded', 'Succeeded', '2026-12-02T10:40:00Z'), c('HelmChartsUpgraded', 'Succeeded', '2026-12-02T10:45:00Z')] } })).toBe('2026-12-02T10:40:00Z');
    // After a change of chart values the node phases only say that the version is applied: the first upgrade remains
    expect(lastUpgradeTime({ metadata: { creationTimestamp: '2026-12-02T10:00:00Z' }, status: { conditions: [c('OSUpgraded', 'VersionApplied', '2026-12-02T13:00:00Z'), c('KubernetesUpgraded', 'VersionApplied', '2026-12-02T13:00:00Z')] } })).toBe('2026-12-02T10:00:00Z');
  });
});
