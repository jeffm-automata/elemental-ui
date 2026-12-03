import {
  REBUILD_PHASES, SNAPSHOT_RECORD_ANNOTATION, SNAPSHOT_RECORD_MAX, LostFacts, controlPlaneHealth, failureOutcome, lostBlock, parseSnapshotRecord, restoreBlock,
  restoreRequest, restoreViews, runningRestore, snapshotRecordStale, snapshotRecordValue
} from '../restore';
import { SnapshotRow } from '../manage';

// What the restore controller really wrote on the rebuild path (see the comment in the file)
const lab = require('./restore-objects-lost.json').items;
const views = restoreViews(lab, 'e3p-restoreb-c1');
const byName = (n: string) => views.find((v) => v.name === n)!;

const row = (name: string, created: string, over: Partial<SnapshotRow> = {}): SnapshotRow => ({
  name, node: 'cp-a', location: `s3://snapshots/demo/${ name }`, s3: true, size: 37000000, created, ready: true, error: '', ...over
});

describe('the request to rebuild a lost control plane', () => {
  it('is the same object with the statement that the control plane is lost, and only for the bucket', () => {
    const r = restoreRequest('demo', 'ns', { name: 'on-demand-demo-cp-a-1796120000', s3: true }, 'abc', true);

    expect(r.spec).toStrictEqual({
      clusterName: 'demo', snapshotName: 'on-demand-demo-cp-a-1796120000', source: 's3', controlPlaneLost: true
    });
    expect(r.kind).toBe('EtcdRestore');
    expect(() => restoreRequest('demo', 'ns', { name: 'a', s3: false }, 'abc', true)).toThrow('S3 bucket');
    expect(() => restoreRequest('demo', 'ns', { name: 'a b', s3: true }, 'abc', true)).toThrow('not a snapshot name');
  });

  it('a restore in place never carries the statement', () => {
    expect('controlPlaneLost' in restoreRequest('demo', 'ns', { name: 'a', s3: true }, 'abc').spec).toBe(false);
  });
});

describe('what the page shows of a rebuild (objects written by the controller in the lab)', () => {
  it('shows a rebuild that succeeded as a rebuild, with the provider\'s last word', () => {
    const v = byName('b2');

    expect(v.state).toBe('succeeded');
    expect(v.rebuilding).toBe(true);
    expect(v.rebuild).toStrictEqual({
      phase:   'Completed',
      message: 'snapshot on-demand-e3p-restoreb-c1-cp-x9pvf-1796233869 was restored on machine e3p-restoreb-c1-cp-97ggw and its node is Ready; the control plane is scaled up to its replicas by ordinary joins.',
      machine: 'e3p-restoreb-c1-cp-97ggw',
    });
    expect(v.message).toContain('4 nodes Ready, 3 control plane machines');
    expect(v.source).toBe('s3');
    expect(v.started).toBe('2026-12-02T18:33:15Z');
  });

  it('a refusal of the provider says that nothing was changed, in the provider\'s words', () => {
    const v = byName('b1');

    expect(v.state).toBe('failed');
    expect(v.outcome).toBe('refused');
    expect(v.rebuilding).toBe(true);
    expect(v.lost).toBe(false);
    expect(v.message).toContain('request the restore with confirmControlPlaneLost. Nothing was changed.');
  });

  it('a rebuild that restored the data but did not finish is not called unchanged', () => {
    const v = byName('b1c');

    expect(v.outcome).toBe('rebuiltIncomplete');
    expect(v.lost).toBe(true);
    expect(v.rebuilding).toBe(true);
  });

  it('a wrong snapshot name fails in the checks: nothing changed, and it was on the way to a rebuild', () => {
    const v = byName('f-name');

    expect(v.outcome).toBe('unchanged');
    expect(v.rebuilding).toBe(true);
  });

  it('tells a rebuild that failed at the provider from one that was refused', () => {
    expect(failureOutcome('the rebuild of the control plane failed: machine x did not restore the snapshot within 30m0s')).toBe('rebuildFailed');
    expect(failureOutcome('the control plane provider did not finish within 50m0s; last: Restoring: x')).toBe('rebuildFailed');
    expect(failureOutcome('the control plane provider did not answer the rebuild request within 5m0s: is the carried provider installed?')).toBe('rebuildFailed');
    expect(failureOutcome('something else')).toBe('unknown');
  });

  it('shows the steps of a rebuild: a request that states the loss is a rebuild until the backend decides', () => {
    const o = (status: any, spec: any = {}) => restoreViews([{
      metadata: { name: 'r', creationTimestamp: '2026-12-03T10:00:00Z' },
      spec:     {
        clusterName: 'c', snapshotName: 's', source: 's3', ...spec
      },
      status
    }], 'c')[0];

    expect(o(undefined, { controlPlaneLost: true }).steps.map((s) => s.phase)).toStrictEqual(REBUILD_PHASES);
    expect(o({ phase: 'Validating', apiDownSince: '2026-12-03T10:00:20Z' }).rebuilding).toBe(true);
    const r = o({
      phase: 'Rebuilding', controlPlane: 'c-cp', startedAt: '2026-12-03T10:01:30Z', message: 'control plane provider: Checking: probe 3'
    }, { controlPlaneLost: true });

    expect(r.steps).toStrictEqual([{ phase: 'Validating', state: 'done' }, { phase: 'Rebuilding', state: 'active' }, { phase: 'Verifying', state: 'waiting' }]);
    expect(runningRestore([r])).toBe(r);
    // The statement on a cluster that answers: the backend restores in place, and the page shows that
    const inPlace = o({ phase: 'Arming', servers: [{ name: 'a', role: 'init' }] }, { controlPlaneLost: true });

    expect(inPlace.rebuilding).toBe(false);
    expect(inPlace.steps.map((s) => s.phase)).toStrictEqual(['Validating', 'Arming', 'Restoring', 'Verifying']);
    expect(o({ phase: 'Verifying', rebuilt: true }).steps.map((s) => s.state)).toStrictEqual(['done', 'done', 'active']);
  });
});

describe('the copy of the S3 rows on the Cluster object', () => {
  const rows = [
    row('etcd-snapshot-cp-a-100', '2026-12-03T10:00:00Z'),
    row('on-demand-demo-cp-a-200', '2026-12-03T10:05:00Z'),
    row('on-demand-demo-cp-a-200', '2026-12-03T10:05:00Z', { node: 'cp-b' }),
    row('etcd-snapshot-cp-a-300', '2026-12-03T10:10:00Z', { s3: false, location: 'file:///var/lib/x' }),
    row('etcd-snapshot-cp-a-400', '2026-12-03T10:15:00Z', { ready: false }),
    row('bad name', '2026-12-03T10:20:00Z'),
  ];
  const cluster = (value?: string) => ({ metadata: { annotations: value === undefined ? {} : { [SNAPSHOT_RECORD_ANNOTATION]: value } } });

  it('keeps usable objects of the bucket only, newest first, once per name, without anything secret', () => {
    const value = snapshotRecordValue(rows, '1.37.2-31.2-e3p.1', '2026-12-03T10:21:00Z');
    const rec = parseSnapshotRecord(cluster(value))!;

    expect(rec.at).toBe('2026-12-03T10:21:00Z');
    expect(rec.release).toBe('1.37.2-31.2-e3p.1');
    expect(rec.rows.map((r) => r.name)).toStrictEqual(['on-demand-demo-cp-a-200', 'etcd-snapshot-cp-a-100']);
    expect(rec.rows[0]).toStrictEqual({
      name: 'on-demand-demo-cp-a-200', node: '', location: 's3://snapshots/demo/on-demand-demo-cp-a-200', s3: true, size: 37000000, created: '2026-12-03T10:05:00Z', ready: true, error: ''
    });
    expect(Object.keys(JSON.parse(value)).sort()).toStrictEqual(['at', 'release', 'snapshots']);
    expect(Object.keys(JSON.parse(value).snapshots[0]).sort()).toStrictEqual(['c', 'l', 'n', 's']);
  });

  it('is bounded', () => {
    const many = Array.from({ length: 80 }, (_, i) => row(`etcd-snapshot-cp-a-${ 1000 + i }`, `2026-12-03T10:00:${ `${ i % 60 }`.padStart(2, '0') }Z`));
    const value = snapshotRecordValue(many, '', 'x');

    expect(JSON.parse(value).snapshots).toHaveLength(SNAPSHOT_RECORD_MAX);
    expect(value.length).toBeLessThan(8000);
  });

  it('is written again only when the rows or the release change, never for the time alone', () => {
    const kept = cluster(snapshotRecordValue(rows, 'r1', '2026-12-03T10:21:00Z'));

    expect(snapshotRecordStale(cluster(), rows, 'r1')).toBe(true);
    expect(snapshotRecordStale(kept, rows, 'r1')).toBe(false);
    expect(snapshotRecordStale(kept, [...rows].reverse(), 'r1')).toBe(false);
    expect(snapshotRecordStale(kept, rows, 'r2')).toBe(true);
    expect(snapshotRecordStale(kept, [...rows, row('on-demand-demo-cp-a-500', '2026-12-03T10:30:00Z')], 'r1')).toBe(true);
    expect(snapshotRecordStale(kept, rows.slice(1), 'r1')).toBe(true);
  });

  it('an empty list neither creates a copy nor replaces one', () => {
    const kept = cluster(snapshotRecordValue(rows, 'r1', 'x'));

    expect(snapshotRecordStale(cluster(), [], 'r1')).toBe(false);
    expect(snapshotRecordStale(kept, [], 'r1')).toBe(false);
    expect(snapshotRecordStale(kept, [rows[3]], 'r1')).toBe(false);
  });

  it('reads nothing from an annotation that is not its own format, and drops names that cannot be passed on', () => {
    expect(parseSnapshotRecord(cluster())).toBeNull();
    expect(parseSnapshotRecord(cluster('not json'))).toBeNull();
    expect(parseSnapshotRecord(cluster('{"at":"x"}'))).toBeNull();
    expect(parseSnapshotRecord(null)).toBeNull();
    expect(parseSnapshotRecord(cluster('{"at":"x","snapshots":[{"n":"ok-1","c":"t"},{"n":"a; rm -rf /"},{}]}'))!.rows.map((r) => r.name)).toStrictEqual(['ok-1']);
  });
});

describe('when a rebuild of the control plane is offered', () => {
  const machine = (name: string, healthy: string, phase = 'Running') => ({ metadata: { name, labels: { 'cluster.x-k8s.io/control-plane': '' } }, status: { phase, conditions: [{ type: 'NodeHealthy', status: healthy }] } });
  const cp = { status: { initialization: { controlPlaneInitialized: true } } };
  const lostHealth = controlPlaneHealth([machine('a', 'Unknown'), machine('b', 'Unknown'), machine('c', 'False')], cp);
  const facts = (over: Partial<LostFacts> = {}): LostFacts => ({
    api: 'served', canCreate: true, restoreRunning: false, health: lostHealth, reachable: false, s3Target: true, deleting: false, ...over
  });

  it('is offered when no control plane machine is healthy, Rancher does not reach the API and there is a bucket', () => {
    expect(lostBlock(facts())).toBe('');
  });

  it('is offered when no control plane Machine object is left at all (after a rebuild that failed)', () => {
    expect(lostBlock(facts({ health: controlPlaneHealth([], cp) }))).toBe('');
  });

  it('does not exist while ONE control plane machine is healthy, whatever else is true', () => {
    const one = controlPlaneHealth([machine('a', 'True'), machine('b', 'Unknown'), machine('c', 'Unknown')], cp);

    expect(lostBlock(facts({ health: one }))).toBe('notLost');
    expect(lostBlock(facts({
      health: one, reachable: false, api: 'absent'
    }))).toBe('notLost');
    expect(lostBlock(facts({ health: controlPlaneHealth([machine('a', 'True'), machine('b', 'True'), machine('c', 'True')], cp) }))).toBe('notLost');
  });

  it('does not exist for a cluster that is still being created, or when the machines cannot be read', () => {
    expect(lostBlock(facts({ health: controlPlaneHealth([machine('a', 'Unknown', 'Provisioning')], { status: {} }) }))).toBe('notLost');
    expect(lostBlock(facts({ health: null }))).toBe('notLost');
  });

  it('waits while Rancher still reports the API as reachable', () => {
    expect(lostBlock(facts({ reachable: true }))).toBe('stillReachable');
  });

  it('is not offered without a bucket, without the controller or the right, during a restore or a deletion', () => {
    expect(lostBlock(facts({ s3Target: false }))).toBe('noS3Target');
    expect(lostBlock(facts({ api: 'absent' }))).toBe('noController');
    expect(lostBlock(facts({ canCreate: false }))).toBe('noRight');
    expect(lostBlock(facts({ api: 'denied' }))).toBe('noRight');
    expect(lostBlock(facts({ canCreate: undefined }))).toBe('unknown');
    expect(lostBlock(facts({ restoreRunning: true }))).toBe('restoreRunning');
    expect(lostBlock(facts({ deleting: true }))).toBe('deleting');
  });

  it('the restore in place stays blocked in the same state', () => {
    expect(restoreBlock({
      api: 'served', canCreate: true, restoreRunning: false, reachable: false, health: lostHealth, serversNotReady: null, paused: false, upgradeRunning: false, configuring: false, rollout: '', snapshotJobRunning: false
    })).toBe('controlPlaneLost');
  });
});
