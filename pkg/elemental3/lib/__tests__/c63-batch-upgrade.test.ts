/**
 * C63 (J-UPGRADE-08): upgrade many clusters in one action from the cluster list. The queue (lib/batch.ts) is run here
 * against simulated clusters: each has a Cluster API Cluster (its annotations) and a Release that a simulated
 * Lifecycle Manager moves from pending to applied or failed. The upgrade write is lib/upgrade.ts, as on the cluster page.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  BATCH_ANNOTATION, BATCH_LEASE_ANNOTATION, BatchIO, BatchRecord, DEFAULT_CONCURRENCY, FREE_LEASE, LEASE_MS, MemberView, PREFLIGHT_HOLD_MS, START_GRACE_MS,
  advance, annotationSwap, batchPreflight, catalogEntryFor, clearPatch, isActive, joinPatch, memberStatus, newBatch, newBatchId, parseRecord, planStep,
  recordText, releaseChoices, stopBatch, summaries
} from '../batch';
import { ReleaseOption, ReleaseRef, buildRelease } from '../release';
import { releaseWrite } from '../upgrade';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');

const REG = 'registry.example/suse/rke2-manifest';
const T0 = Date.parse('2026-12-27T12:00:00Z');
const ref = (version: string, registry = REG): ReleaseRef => ({ registry, version });

function appliedRelease(name: string, version: string): any {
  return {
    metadata: {
      name: `${ name }-release`, namespace: 'elemental-system', generation: 1
    },
    spec:   { version, registry: REG },
    status: {
      observedGeneration: 1,
      version,
      conditions:         [{
        type: 'Applied', status: 'True', reason: 'Applied'
      }]
    },
  };
}

type Fate = 'apply' | 'fail' | 'hold' | 'refuse' | 'retryThenApply';

interface SimCluster {
  name: string;
  annotations: Record<string, string>;
  release: any;
  fate: Fate;
  /** Simulated time when the Lifecycle Manager finishes */
  doneAt?: number;
  readable: boolean;
}

/** Clusters, their Releases and a simulated Lifecycle Manager; time moves only by tick(). */
class Sim {
  now = T0;
  clusters = new Map<string, SimCluster>();
  /** Every write of a Release, as the page would send it */
  writes: { key: string; method: string; path: string; body: any }[] = [];
  /** Highest number of members upgrading at the same moment */
  peak = 0;
  startOrder: string[] = [];
  upgradeMs = 5 * 60 * 1000;
  /** Calls into the simulation yield to other promises in between, so that two pages really interleave */
  async yieldNow() {
    await Promise.resolve();
  }

  add(name: string, version = '1.0.0', fate: Fate = 'apply') {
    this.clusters.set(`ns/${ name }`, {
      name, annotations: {}, release: appliedRelease(name, version), fate, readable: true
    });
  }

  running(): number {
    return [...this.clusters.values()].filter((c) => c.doneAt !== undefined && c.release?.status?.version !== c.release?.spec?.version && c.fate !== 'fail').length;
  }

  /** Puts the batch's records on the Clusters as the page does when the user starts it (merge patch) */
  join(keys: string[], target: ReleaseRef, limit: number, onFailure: 'stop' | 'continue', id = 'b1') {
    newBatch(keys, target, limit, onFailure, this.now, id).forEach(({ key, record }) => {
      Object.assign(this.clusters.get(key)!.annotations, joinPatch(record).metadata.annotations);
    });
  }

  record(key: string): BatchRecord | null {
    return parseRecord(this.clusters.get(key)!.annotations[BATCH_ANNOTATION]);
  }

  io(owner: string, opts: { crashAfterClaim?: boolean } = {}): BatchIO {
    return {
      owner,
      now:  () => this.now,
      read: async() => {
        await this.yieldNow();

        return [...this.clusters.entries()].filter(([, c]) => !!parseRecord(c.annotations[BATCH_ANNOTATION])).map(([key, c]) => ({
          key,
          raw:     c.annotations[BATCH_ANNOTATION],
          record:  parseRecord(c.annotations[BATCH_ANNOTATION]) as BatchRecord,
          release: c.readable ? JSON.parse(JSON.stringify(c.release)) : undefined,
          lease:   c.annotations[BATCH_LEASE_ANNOTATION],
        }));
      },
      swapRecord: async(key, raw, next) => {
        await this.yieldNow();
        const c = this.clusters.get(key)!;

        if (c.annotations[BATCH_ANNOTATION] !== raw) {
          return false;
        }
        c.annotations[BATCH_ANNOTATION] = recordText(next);

        return true;
      },
      swapLease: async(key, raw, next) => {
        await this.yieldNow();
        const c = this.clusters.get(key)!;

        if ((c.annotations[BATCH_LEASE_ANNOTATION] ?? FREE_LEASE) !== raw) {
          return false;
        }
        c.annotations[BATCH_LEASE_ANNOTATION] = next;

        return true;
      },
      start: async(key, target) => {
        if (opts.crashAfterClaim) {
          throw new Error('page closed');
        }
        await this.yieldNow();
        const c = this.clusters.get(key)!;
        // The cluster page's own write (lib/upgrade.ts)
        const w = releaseWrite({
          clusterName: c.name, target, existing: c.release
        });

        this.writes.push({
          key, method: w.method, path: w.path, body: w.body
        });
        if (c.fate === 'refuse') {
          throw new Error('admission webhook "release.lifecycle.suse.com" denied the request: target is withdrawn');
        }
        c.release = {
          ...c.release,
          metadata: { ...c.release.metadata, generation: c.release.metadata.generation + 1 },
          spec:     { ...c.release.spec, ...w.body.spec },
        };
        c.doneAt = this.now + this.upgradeMs;
        this.startOrder.push(key);
        this.peak = Math.max(this.peak, this.running());
      },
    };
  }

  /** The Lifecycle Manager in each cluster moves on */
  tick(ms: number) {
    this.now += ms;
    this.clusters.forEach((c) => {
      const r = c.release;

      if (c.doneAt === undefined || r.status.version === r.spec.version) {
        return;
      }
      const gen = r.metadata.generation;

      if (c.fate === 'hold') {
        r.status = {
          ...r.status,
          observedGeneration: gen,
          preflight:          {
            version:   r.spec.version,
            passed:    false,
            checkedAt: new Date(this.now).toISOString(),
            checks:    [{
              name: 'NodeDiskSpace', state: 'Failed', message: 'node-1 has 2 GiB free, 6 GiB needed'
            }]
          },
          conditions: [{
            type: 'PreflightPassed', status: 'False', reason: 'Failed', message: 'NodeDiskSpace: node-1 has 2 GiB free'
          }, {
            type: 'Applied', status: 'False', reason: 'Pending'
          }],
        };

        return;
      }
      if (c.fate === 'fail' && this.now >= c.doneAt - this.upgradeMs / 2) {
        r.status = {
          ...r.status,
          observedGeneration: gen,
          conditions:         [{
            type: 'OSUpgraded', status: 'False', reason: 'Failed', message: 'Node node-1: drain timed out. Giving up after 3 retries'
          }, {
            type: 'Applied', status: 'False', reason: 'Failed'
          }],
        };

        return;
      }
      if (this.now >= c.doneAt) {
        r.status = {
          ...r.status,
          observedGeneration: gen,
          version:            r.spec.version,
          conditions:         [{
            type: 'Applied', status: 'True', reason: 'Applied'
          }]
        };

        return;
      }
      const retrying = c.fate === 'retryThenApply';

      r.status = {
        ...r.status,
        observedGeneration: gen,
        conditions:         [{
          type: 'OSUpgraded', status: 'False', reason: retrying ? 'Failed' : 'InProgress', message: retrying ? 'Retry 1 of 3 in progress: node node-1 failed' : 'Upgrading node-1'
        }],
      };
    });
  }

  /** Pages advance and the clusters move until nothing changes; returns the number of steps */
  run(ios: BatchIO[], stepMs = 15000, max = 400): Promise<number> {
    const loop = async(i: number): Promise<number> => {
      if (i >= max) {
        return i;
      }
      await Promise.all(ios.map((io) => advance(io)));
      this.peak = Math.max(this.peak, this.running());
      this.tick(stepMs);
      const all = [...this.clusters.keys()].map((k) => this.record(k)).filter((r) => !!r) as BatchRecord[];

      if (all.every((r) => !isActive(r))) {
        return i + 1;
      }

      return loop(i + 1);
    };

    return loop(0);
  }
}

const tenClusters = (fates: Record<number, Fate> = {}) => {
  const sim = new Sim();

  for (let i = 0; i < 10; i++) {
    sim.add(`c${ i }`, '1.0.0', fates[i] || 'apply');
  }

  return sim;
};
const keysOf = (sim: Sim) => [...sim.clusters.keys()];

describe('batch record (annotation on each Cluster)', () => {
  it('round-trips and refuses what is not a record of ours', () => {
    const [{ record }] = newBatch(['ns/a'], ref('1.1.0'), 1, 'stop', T0, 'b1');

    expect(parseRecord(recordText(record))).toEqual(record);
    expect(recordText(parseRecord(recordText(record)) as BatchRecord)).toBe(recordText(record));
    ['', 'x', '{}', '{"v":2}', JSON.stringify({ ...record, state: 'odd' }), JSON.stringify({ ...record, target: 'no-version' })].forEach((t) => expect(parseRecord(t)).toBeNull());
  });

  it('keeps the limit between 1 and the number of clusters; default 1 (C62)', () => {
    expect(DEFAULT_CONCURRENCY).toBe(1);
    expect(newBatch(['a', 'b', 'c'], ref('1.1.0'), 0, 'stop', T0, 'b')[0].record.limit).toBe(1);
    expect(newBatch(['a', 'b', 'c'], ref('1.1.0'), 9, 'stop', T0, 'b')[0].record.limit).toBe(3);
    expect(newBatch(['a', 'b', 'c'], ref('1.1.0'), 2, 'continue', T0, 'b').map((m) => [m.record.order, m.record.total, m.record.onFailure])).toEqual([[0, 3, 'continue'], [1, 3, 'continue'], [2, 3, 'continue']]);
    expect(newBatchId(T0, () => 0.5)).toMatch(/^b[0-9a-z]+$/);
  });

  it('patches: join writes the record and a free lease; clear removes both; a swap tests the text first', () => {
    const [{ record }] = newBatch(['ns/a'], ref('1.1.0'), 1, 'stop', T0, 'b1');

    expect(joinPatch(record)).toEqual({ metadata: { annotations: { [BATCH_ANNOTATION]: recordText(record), [BATCH_LEASE_ANNOTATION]: FREE_LEASE } } });
    expect(clearPatch()).toEqual({ metadata: { annotations: { [BATCH_ANNOTATION]: null, [BATCH_LEASE_ANNOTATION]: null } } });
    expect(annotationSwap(BATCH_ANNOTATION, 'old', 'new')).toEqual([
      {
        op: 'test', path: '/metadata/annotations/elemental.suse.com~1upgrade-batch', value: 'old'
      },
      {
        op: 'replace', path: '/metadata/annotations/elemental.suse.com~1upgrade-batch', value: 'new'
      },
    ]);
  });
});

describe('releases offered for the selection', () => {
  const known: ReleaseOption[] = [
    {
      registry: REG, version: '1.0.0', source: 'catalog', lineage: 'rke2', kubernetes: 'v1.36.1+rke2r1'
    },
    {
      registry: REG, version: '1.1.0', source: 'catalog', lineage: 'rke2', kubernetes: 'v1.36.2+rke2r1'
    },
    {
      registry: REG, version: '1.2.0', source: 'catalog', lineage: 'rke2', kubernetes: 'v1.37.1+rke2r1'
    },
    {
      registry: REG, version: '1.3.0', source: 'catalog', lineage: 'rke2', kubernetes: 'v1.37.2+rke2r1', withdrawn: true, withdrawnReason: 'CVE'
    },
    {
      registry: 'registry.example/suse/other-manifest', version: '9.0.0', source: 'catalog', lineage: 'other', kubernetes: 'v1.36.1+rke2r1'
    },
  ];

  it('offers only what is valid for every selected cluster, and names per cluster why the rest is not', () => {
    const res = releaseChoices([
      {
        key: 'ns/a', name: 'a', current: ref('1.0.0'), kubernetes: ''
      },
      {
        key: 'ns/b', name: 'b', current: ref('1.1.0'), kubernetes: ''
      },
    ], known);

    expect(res.offered.map((o) => o.version)).toEqual(['1.2.0']);
    expect((res.offered[0] as any).blocked).toBeUndefined();
    // 1.1.0: valid for a only; b runs it already
    expect(res.notForAll).toEqual([{
      ref:        `${ REG }:1.1.0`,
      version:    '1.1.0',
      validFor:   1,
      excludedBy: [{
        key: 'ns/b', name: 'b', blocked: 'notNewer'
      }]
    }]);
    // 1.0.0 (older or same), 1.3.0 (withdrawn), 9.0.0 (other line) are valid for none
    expect(res.validForNone).toBe(3);
  });

  it('a cluster whose nodes run an older Kubernetes excludes a release that skips a minor', () => {
    const res = releaseChoices([
      {
        key: 'ns/a', name: 'a', current: ref('1.0.0'), kubernetes: 'v1.35.9+rke2r1'
      },
      {
        key: 'ns/b', name: 'b', current: ref('1.0.0'), kubernetes: ''
      },
    ], known);

    expect(res.offered.map((o) => o.version)).toEqual(['1.1.0']);
    expect(res.notForAll.find((n) => n.version === '1.2.0')?.excludedBy).toEqual([{
      key: 'ns/a', name: 'a', blocked: 'skippedMinor'
    }]);
  });

  it('nothing selected, nothing offered', () => {
    expect(releaseChoices([], known)).toEqual({
      offered: [], notForAll: [], validForNone: 0
    });
  });

  it('takes the catalog entry of the target the way the cluster page does', () => {
    expect(catalogEntryFor(known, true, ref('1.2.0'))?.version).toBe('1.2.0');
    expect(catalogEntryFor(known, true, ref('7.0.0'))).toBeNull();
    expect(catalogEntryFor(known, false, ref('1.2.0'))).toBeUndefined();
  });
});

describe('pre-flight of each selected cluster before the start', () => {
  const nodes = [
    { metadata: { name: 'n1', labels: { 'node-role.kubernetes.io/control-plane': 'true' } }, status: { conditions: [{ type: 'Ready', status: 'True' }] } },
  ];
  const base = {
    key: 'ns/a', reachable: true, nodes, release: appliedRelease('a', '1.0.0'), target: ref('1.1.0'), dryRunError: '', otherBatch: '', rollingOut: ''
  };

  it('passes with the cluster page checks and the batch checks', () => {
    const p = batchPreflight(base);

    expect(p.passed).toBe(true);
    expect(p.checks.map((c) => c.key)).toEqual(['nodesReady', 'noneCordoned', 'noUpgradeRunning', 'newer', 'accepted']);
    expect(p.batch.map((c) => [c.key, c.passed])).toEqual([['reachable', true], ['notInBatch', true], ['notRollingOut', true], ['canRecord', null]]);
  });

  it('each reason excludes the cluster, with what to show', () => {
    expect(batchPreflight({
      ...base, reachable: false, dryRunError: undefined
    }).passed).toBe(false);
    expect(batchPreflight({ ...base, otherBatch: 'b9' }).batch.find((c) => c.key === 'notInBatch')).toEqual({
      key: 'notInBatch', passed: false, params: { batch: 'b9' }
    });
    expect(batchPreflight({ ...base, rollingOut: 'MachineDeployment w' }).passed).toBe(false);
    expect(batchPreflight({ ...base, canRecord: false }).passed).toBe(false);
    const refused = batchPreflight({ ...base, dryRunError: 'target is withdrawn' });

    expect(refused.passed).toBe(false);
    expect(refused.checks.find((c) => c.key === 'accepted')?.params.error).toBe('target is withdrawn');
    // the dry run not answered yet: not startable
    expect(batchPreflight({ ...base, dryRunError: undefined }).passed).toBe(false);
    const cordoned = batchPreflight({ ...base, nodes: [{ ...nodes[0], spec: { unschedulable: true } }] });

    expect(cordoned.checks.find((c) => c.key === 'noneCordoned')?.passed).toBe(false);
    const withdrawn = batchPreflight({
      ...base,
      catalogEntry: {
        registry: REG, version: '1.1.0', source: 'catalog', withdrawn: true, withdrawnReason: 'bad'
      }
    });

    expect(withdrawn.passed).toBe(false);
  });
});

describe('the queue', () => {
  it('10 clusters, 3 at a time: never more than 3, in order, all applied, one write each', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim), ref('1.1.0'), 3, 'stop');
    const steps = await sim.run([sim.io('page-a')]);

    expect(sim.peak).toBe(3);
    expect(sim.startOrder).toEqual(keysOf(sim));
    expect(keysOf(sim).map((k) => sim.record(k)?.state)).toEqual(Array(10).fill('applied'));
    expect(keysOf(sim).map((k) => sim.clusters.get(k)!.release.status.version)).toEqual(Array(10).fill('1.1.0'));
    expect(sim.writes).toHaveLength(10);
    // The same request as the cluster page sends: a merge patch of the Release's spec
    expect(sim.writes[0]).toEqual({
      key: 'ns/c0', method: 'patch', path: '/apis/lifecycle.suse.com/v1alpha1/namespaces/elemental-system/releases/c0-release', body: { spec: { version: '1.1.0', registry: REG } }
    });
    // 10 clusters of 5 minutes, 3 at a time: 4 rounds (and a few 15 s steps between)
    expect(steps).toBeLessThan(4 * 21 + 10);
    const [s] = summaries(await sim.io('x').read(), sim.now);

    expect(s).toMatchObject({
      id: 'b1', total: 10, visible: 10, done: true, stoppedBy: '', failedKeys: []
    });
    expect(s.counts.applied).toBe(10);
  });

  it('limit 1 (the default) upgrades one cluster after the other', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim).slice(0, 4), ref('1.1.0'), DEFAULT_CONCURRENCY, 'stop');
    await sim.run([sim.io('page-a')]);
    expect(sim.peak).toBe(1);
    expect(sim.startOrder).toEqual(['ns/c0', 'ns/c1', 'ns/c2', 'ns/c3']);
    // the clusters not selected are untouched
    expect(keysOf(sim).slice(4).map((k) => sim.clusters.get(k)!.release.spec.version)).toEqual(Array(6).fill('1.0.0'));
  });

  it('a failure stops the start of the rest (onFailure stop), and never stops one already running', async() => {
    const sim = tenClusters({ 3: 'fail' });

    sim.join(keysOf(sim), ref('1.1.0'), 2, 'stop');
    await sim.run([sim.io('page-a')]);
    const states = keysOf(sim).map((k) => sim.record(k)?.state);

    // c2 and c3 run together; c3 fails half-way; c2 is not stopped by it and finishes; nothing after c3 is started
    expect(states.slice(0, 3)).toEqual(['applied', 'applied', 'applied']);
    expect(states[3]).toBe('failed');
    expect(sim.record('ns/c3')).toMatchObject({ reason: 'upgradeFailed', detail: 'Node node-1: drain timed out. Giving up after 3 retries' });
    expect(states.slice(4)).toEqual(Array(6).fill('stopped'));
    expect(sim.record('ns/c7')).toMatchObject({ reason: 'failure', detail: 'ns/c3' });
    expect(sim.startOrder).toEqual(['ns/c0', 'ns/c1', 'ns/c2', 'ns/c3']);
    // c2 was still upgrading when c3 failed
    expect(sim.clusters.get('ns/c2')!.doneAt).toBeGreaterThan(sim.clusters.get('ns/c3')!.doneAt! - sim.upgradeMs / 2);
    const [s] = summaries(await sim.io('x').read(), sim.now);

    expect(s).toMatchObject({
      done: true, stoppedBy: 'failure', failedKeys: ['ns/c3']
    });
  });

  it('with onFailure continue one failed cluster does not keep the others from upgrading', async() => {
    const sim = tenClusters({ 3: 'fail', 6: 'refuse' });

    sim.join(keysOf(sim), ref('1.1.0'), 2, 'continue');
    await sim.run([sim.io('page-a')]);
    const states = keysOf(sim).map((k) => sim.record(k)?.state);

    expect(states).toEqual(['applied', 'applied', 'applied', 'failed', 'applied', 'applied', 'failed', 'applied', 'applied', 'applied']);
    expect(sim.record('ns/c6')).toMatchObject({ reason: 'writeRefused' });
    expect(sim.record('ns/c6')?.detail).toContain('target is withdrawn');
  });

  it('a refused write stops the rest with onFailure stop', async() => {
    const sim = tenClusters({ 1: 'refuse' });

    sim.join(keysOf(sim).slice(0, 5), ref('1.1.0'), 1, 'stop');
    await sim.run([sim.io('page-a')]);
    expect(keysOf(sim).slice(0, 5).map((k) => sim.record(k)?.state)).toEqual(['applied', 'failed', 'stopped', 'stopped', 'stopped']);
  });

  it('the Lifecycle Manager retrying a node keeps the place; it is not a failure', async() => {
    const sim = tenClusters({ 0: 'retryThenApply' });

    sim.join(keysOf(sim).slice(0, 2), ref('1.1.0'), 1, 'stop');
    await advance(sim.io('a'));
    sim.tick(60000);
    const [m] = await sim.io('a').read();

    expect(memberStatus(m, sim.now).phase).toBe('retrying');
    expect(planStep(await sim.io('a').read(), sim.now).start).toEqual([]);
    await sim.run([sim.io('a')]);
    expect(['ns/c0', 'ns/c1'].map((k) => sim.record(k)?.state)).toEqual(['applied', 'applied']);
  });

  it('held by the Lifecycle Manager checks: waits, then fails for the batch after the limit', async() => {
    const sim = tenClusters({ 0: 'hold' });

    sim.join(keysOf(sim).slice(0, 3), ref('1.1.0'), 1, 'stop');
    await advance(sim.io('a'));
    sim.tick(15000);
    const st = memberStatus((await sim.io('a').read())[0], sim.now);

    expect(st).toMatchObject({
      phase: 'held', occupies: true, reason: 'preflight'
    });
    expect(st.detail).toContain('NodeDiskSpace');
    sim.tick(PREFLIGHT_HOLD_MS);
    await advance(sim.io('a'));
    expect(['ns/c0', 'ns/c1', 'ns/c2'].map((k) => sim.record(k)?.state)).toEqual(['failed', 'stopped', 'stopped']);
    expect(sim.record('ns/c0')?.reason).toBe('preflightHeld');
  });

  it('a cluster upgraded from its own page while it waited is not started over that upgrade', async() => {
    const sim = tenClusters();

    sim.join(['ns/c0', 'ns/c1'], ref('1.1.0'), 1, 'continue');
    // c1 gets another upgrade by hand
    const c1 = sim.clusters.get('ns/c1')!;

    c1.release = {
      ...c1.release, metadata: { ...c1.release.metadata, generation: 2 }, spec: { ...c1.release.spec, version: '1.0.5' }
    };
    await sim.run([sim.io('a')]);
    expect(sim.record('ns/c1')).toMatchObject({
      state: 'failed', reason: 'busy', detail: '1.0.5'
    });
    expect(sim.writes.map((w) => w.key)).toEqual(['ns/c0']);
  });

  it('an unreadable Release (control plane restarting) keeps the place and is not a failure', () => {
    const [{ record }] = newBatch(['ns/a'], ref('1.1.0'), 1, 'stop', T0, 'b');
    const started: BatchRecord = {
      ...record, state: 'started', startedAt: new Date(T0).toISOString()
    };

    expect(memberStatus({
      key: 'ns/a', record: started, raw: recordText(started), release: undefined
    }, T0 + 3600000)).toMatchObject({
      phase: 'unknown', occupies: true, terminal: false
    });
  });
});

describe('stop', () => {
  it('clusters not yet started are not started; started ones finish', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim), ref('1.1.0'), 2, 'stop');
    await advance(sim.io('a'));
    sim.tick(15000);
    expect(sim.startOrder).toEqual(['ns/c0', 'ns/c1']);
    const stopped = await stopBatch(sim.io('b'));

    expect(stopped).toEqual(keysOf(sim).slice(2));
    await sim.run([sim.io('a')]);
    expect(sim.startOrder).toEqual(['ns/c0', 'ns/c1']);
    expect(keysOf(sim).map((k) => sim.record(k)?.state)).toEqual(['applied', 'applied', ...Array(8).fill('stopped')]);
    expect(sim.record('ns/c5')?.reason).toBe('byUser');
    expect(summaries(await sim.io('x').read(), sim.now)[0]).toMatchObject({ done: true, stoppedBy: 'byUser' });
  });
});

describe('page reload and several pages', () => {
  it('a reloaded page (a new page with nothing in memory) goes on where the last one stopped', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim), ref('1.1.0'), 3, 'stop');
    // first page: two steps, then the tab is reloaded
    await advance(sim.io('page-before-reload'));
    sim.tick(6 * 60000);
    await advance(sim.io('page-before-reload'));
    expect(sim.startOrder).toHaveLength(6);
    // all it knew is gone; the records on the Clusters are all the new page has
    await sim.run([sim.io('page-after-reload')]);
    expect(sim.startOrder).toEqual(keysOf(sim));
    expect(sim.peak).toBe(3);
    expect(keysOf(sim).map((k) => sim.record(k)?.state)).toEqual(Array(10).fill('applied'));
  });

  it('the lease of a page closed in the middle of a step runs out; then another page goes on', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim).slice(0, 3), ref('1.1.0'), 1, 'stop');
    // the closed page took the lease and never gave it back
    sim.clusters.get('ns/c0')!.annotations[BATCH_LEASE_ANNOTATION] = `closed-page ${ sim.now + LEASE_MS }`;
    expect((await advance(sim.io('b'))).skipped).toBe('leased');
    expect(sim.startOrder).toEqual([]);
    sim.tick(LEASE_MS + 1);
    expect((await advance(sim.io('b'))).started).toEqual(['ns/c0']);
  });

  it('a page closed after recording the start and before the write: the member fails after the grace time', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim).slice(0, 3), ref('1.1.0'), 1, 'continue');
    const r = await advance(sim.io('a', { crashAfterClaim: true }));

    // here the error came back to the step and was recorded at once
    expect(r.refused.map((x) => x.key)).toEqual(['ns/c0']);
    // the case where the page vanished: record says started, the Release never named the target
    const c1 = sim.clusters.get('ns/c1')!;
    const rec = sim.record('ns/c1') as BatchRecord;

    c1.annotations[BATCH_ANNOTATION] = recordText({
      ...rec, state: 'started', startedAt: new Date(sim.now).toISOString()
    });
    sim.tick(START_GRACE_MS - 1000);
    expect(memberStatus((await sim.io('a').read()).find((m) => m.key === 'ns/c1') as MemberView, sim.now).phase).toBe('starting');
    sim.tick(2000);
    await advance(sim.io('a'));
    expect(sim.record('ns/c1')).toMatchObject({ state: 'failed', reason: 'notWritten' });
  });

  it('two pages open at the same time never go over the limit together', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim), ref('1.1.0'), 2, 'stop');
    await sim.run([sim.io('page-a'), sim.io('page-b'), sim.io('page-c')]);
    expect(sim.peak).toBe(2);
    expect(sim.writes).toHaveLength(10);
    expect(new Set(sim.startOrder).size).toBe(10);
    expect(keysOf(sim).map((k) => sim.record(k)?.state)).toEqual(Array(10).fill('applied'));
  });

  it('a member that cannot be read any more is told from the rest: the summary counts what is visible', async() => {
    const sim = tenClusters();

    sim.join(keysOf(sim).slice(0, 4), ref('1.1.0'), 1, 'stop');
    sim.clusters.delete('ns/c0');
    await sim.run([sim.io('a')]);
    const [s] = summaries(await sim.io('a').read(), sim.now);

    expect(s).toMatchObject({
      total: 4, visible: 3, done: true
    });
    expect(sim.startOrder).toEqual(['ns/c1', 'ns/c2', 'ns/c3']);
  });
});

describe('one upgrade write for the cluster page and the batch (lib/upgrade.ts)', () => {
  const existing = appliedRelease('a', '1.0.0');

  it('builds the same object as before the move', () => {
    const target = ref('1.1.0');
    const built = buildRelease('a', target, existing);

    expect(releaseWrite({
      clusterName: 'a', target, existing
    })).toEqual({
      method: 'patch', path: '/apis/lifecycle.suse.com/v1alpha1/namespaces/elemental-system/releases/a-release', body: { spec: built.spec }, contentType: 'application/merge-patch+json'
    });
    expect(releaseWrite({
      clusterName: 'a', target, dryRun: true
    })).toEqual({
      method: 'post', path: '/apis/lifecycle.suse.com/v1alpha1/namespaces/elemental-system/releases?dryRun=All', body: buildRelease('a', target)
    });
    expect(releaseWrite({
      clusterName: 'a', target, existing, classMade: true
    }).body.spec.upgradeStrategy).toBe('InPlace');
    expect(releaseWrite({
      clusterName: 'a', target, existing, classMade: true, replace: true
    }).body.spec.upgradeStrategy).toBe('Replace');
  });

  it('the cluster page writes through it, and the list page too', () => {
    const detail = read('pages', 'ClusterDetail.vue');
    const list = read('pages', 'ClusterList.vue');

    expect(detail).toMatch(/const w = releaseWrite\(\{/);
    expect(detail).not.toMatch(/replaceRelease\(built\)/);
    expect(list).toMatch(/releaseWrite\(\{/);
    expect(list).toMatch(/from '\.\.\/lib\/batch'/);
  });

  it('the list writes only Cluster annotations of the batch (merge patch or tested JSON patch) and the Release through lib/upgrade.ts', () => {
    const list = read('pages', 'ClusterList.vue');

    expect(list).not.toMatch(/requestOptions\('(post|put|delete)'/);
    const patches = [...list.matchAll(/requestOptions\('patch', ([^\n]+)/g)].map((m) => m[1]);

    expect(patches).toHaveLength(4);
    patches.forEach((p) => expect(p).toMatch(/objectPath\(API\.cluster, r\.namespace, r\.name\)/));
    expect(patches.filter((p) => p.includes('annotationSwap('))).toHaveLength(1);
    expect(patches.filter((p) => p.includes('joinPatch(record)'))).toHaveLength(2);
    expect(patches.filter((p) => p.includes('?dryRun=All'))).toHaveLength(1);
    expect(patches.filter((p) => p.includes('clearPatch()'))).toHaveLength(1);
    // the Release: only as releaseWrite builds it
    expect([...list.matchAll(/requestOptions\(w\.method, `\/k8s\/clusters\/\$\{ r\.rancher \}\$\{ w\.path \}`, w\.body, w\.contentType\)/g)]).toHaveLength(2);
  });
});

describe('texts and version', () => {
  const translations: any = yaml.load(read('l10n', 'en-us.yaml'));
  const lookup = (key: string) => key.split('.').reduce((o: any, k) => (o === undefined ? undefined : o[k]), translations);

  it('every elemental3.batch text the list uses exists', () => {
    const list = read('pages', 'ClusterList.vue');
    const keys = [...list.matchAll(/'(elemental3\.batch\.[a-zA-Z.]+)'/g)].map((m) => m[1]);

    expect(keys.length).toBeGreaterThan(10);
    keys.forEach((k) => expect([k, typeof lookup(k)]).toEqual([k, 'string']));
    // phases and reasons named by code
    ['queued', 'starting', 'running', 'retrying', 'held', 'unknown', 'applied', 'failed', 'stopped'].forEach((p) => expect(typeof lookup(`elemental3.batch.phase.${ p }`)).toBe('string'));
    ['notWritten', 'upgradeFailed', 'preflightHeld', 'writeRefused', 'busy', 'failure', 'byUser'].forEach((r) => expect(typeof lookup(`elemental3.batch.reason.${ r }`)).toBe('string'));
    ['reachable', 'notInBatch', 'notRollingOut', 'canRecord'].forEach((c) => ['ok', 'failed', 'unknown'].forEach((v) => expect(typeof lookup(`elemental3.batch.check.${ c }.${ v }`)).toBe('string')));
  });

  it('says the limit of the design on the page', () => {
    expect(lookup('elemental3.batch.limitNote')).toMatch(/only while/);
  });

  it('is 0.7.25', () => {
    expect(JSON.parse(read('package.json')).version).toBe('0.7.25');
  });
});
