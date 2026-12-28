/**
 * C70: five display defects of the batch upgrade (C63) and the chart correction (C67) seen in the lab (L71, L73).
 *  1. The list shows the page's own write at once, and a list that has not caught up yet does not overwrite it (L73 obs. 1).
 *  2. A Release that has not been read yet is not taken as "no Release" by the pre-flight (L73 obs. 2).
 *  3. A long failure reason keeps its end, where the Lifecycle Manager says what to do (L73 obs. 3 / item 5).
 *  4. The batch form does not offer the release already being applied, and says so without "listed below" (L71).
 *  5. The older-Lifecycle-Manager warning names no number of attempts (L71: the lab saw 2, 3 and 5).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  BATCH_ANNOTATION, BATCH_LEASE_ANNOTATION, BatchIO, BatchRecord, DETAIL_MAX, FREE_LEASE, MemberView, OWN_WRITE_HOLD_MS, OWN_WRITE_MAX_MS,
  advance, applyingRef, batchPreflight, joinPatch, newBatch, ownIsNewer, ownWrite, parseRecord, planStep, recordText, releaseChoices,
  shortenMiddle, stopPlan, withOwnWrite
} from '../batch';
import { ReleaseOption, ReleaseRef } from '../release';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const l10n: any = (yaml.load(read('l10n', 'en-us.yaml')) as any).elemental3;
const list = read('pages', 'ClusterList.vue');

const REG = 'registry.example/e3p/rke2-manifest';
const T0 = Date.parse('2026-12-28T13:30:00Z');
const ref = (version: string, registry = REG): ReleaseRef => ({ registry, version });

function release(spec: string, applied: string, conditions: any[] = [{
  type: 'Applied', status: 'True', reason: 'Applied'
}]): any {
  return {
    metadata: { name: 'c1-release', generation: 2 },
    spec:     { version: spec, registry: REG },
    status:   {
      observedGeneration: 2, version: applied, conditions
    },
  };
}

function cluster(rv: string, annotations: Record<string, string>): any {
  return {
    metadata: {
      namespace: 'ns', name: 'c1', resourceVersion: rv, annotations: { other: 'kept', ...annotations }
    }
  };
}

const [{ record: queued }] = newBatch(['ns/c1'], ref('1.1.0'), 1, 'stop', T0, 'b1');
const queuedText = recordText(queued);
const startedText = recordText({
  ...queued, state: 'started', startedAt: new Date(T0).toISOString()
});
const stoppedText = recordText({
  ...queued, state: 'stopped', reason: 'byUser', endedAt: new Date(T0).toISOString()
});

describe('1. the page shows its own write at once (L73 obs. 1)', () => {
  it('takes the written state from the PATCH answer, or what it meant to write when the answer holds no object', () => {
    expect(ownWrite(cluster('120', { [BATCH_ANNOTATION]: queuedText, [BATCH_LEASE_ANNOTATION]: FREE_LEASE }), {}, T0)).toEqual({
      rv: '120', at: T0, batch: queuedText, lease: FREE_LEASE
    });
    // Clear: the answer has no batch annotations any more
    expect(ownWrite(cluster('121', {}), { batch: 'x' }, T0)).toEqual({
      rv: '121', at: T0, batch: undefined, lease: undefined
    });
    expect(ownWrite(undefined, { batch: queuedText, lease: FREE_LEASE }, T0)).toEqual({
      rv: '', at: T0, batch: queuedText, lease: FREE_LEASE
    });
  });

  it('after Clear, a list still holding the old object does not bring the batch back', () => {
    const own = ownWrite(cluster('205', {}), {}, T0);
    const stale = cluster('201', { [BATCH_ANNOTATION]: stoppedText, [BATCH_LEASE_ANNOTATION]: FREE_LEASE });

    expect(ownIsNewer(stale, own, T0 + 5000)).toBe(true);
    const shown = withOwnWrite(stale, own);

    expect(parseRecord(shown.metadata.annotations[BATCH_ANNOTATION])).toBeNull();
    expect(shown.metadata.annotations[BATCH_LEASE_ANNOTATION]).toBeUndefined();
    expect(shown.metadata.annotations.other).toBe('kept');
    // the listed object itself is not changed
    expect(stale.metadata.annotations[BATCH_ANNOTATION]).toBe(stoppedText);
  });

  it('after Start and Stop, the written record is shown, not the older one of the list', () => {
    const afterStart = ownWrite(cluster('310', { [BATCH_ANNOTATION]: startedText, [BATCH_LEASE_ANNOTATION]: FREE_LEASE }), {}, T0);

    expect(ownIsNewer(cluster('300', {}), afterStart, T0 + 20000)).toBe(true);
    expect(parseRecord(withOwnWrite(cluster('300', {}), afterStart).metadata.annotations[BATCH_ANNOTATION])?.state).toBe('started');

    const afterStop = ownWrite(cluster('410', { [BATCH_ANNOTATION]: stoppedText }), {}, T0);

    expect(ownIsNewer(cluster('400', { [BATCH_ANNOTATION]: queuedText }), afterStop, T0 + 9000)).toBe(true);
  });

  it('gives way once the list has caught up, or when another page wrote after it', () => {
    const own = ownWrite(cluster('500', { [BATCH_ANNOTATION]: startedText }), {}, T0);

    expect(ownIsNewer(cluster('500', { [BATCH_ANNOTATION]: startedText }), own, T0 + 1000)).toBe(false);
    expect(ownIsNewer(cluster('512', { [BATCH_ANNOTATION]: stoppedText }), own, T0 + 1000)).toBe(false);
    // resourceVersions of different length compare as numbers
    expect(ownIsNewer(cluster('99', {}), ownWrite(cluster('100', {}), {}, T0), T0)).toBe(true);
    expect(ownIsNewer(cluster('1000', {}), ownWrite(cluster('999', {}), {}, T0), T0)).toBe(false);
    expect(ownIsNewer(cluster('1', {}), undefined, T0)).toBe(false);
  });

  it('without comparable versions, holds the own write while the list differs, for a short time only', () => {
    const own = ownWrite(undefined, { batch: startedText, lease: FREE_LEASE }, T0);
    const stale = cluster('', { [BATCH_ANNOTATION]: queuedText, [BATCH_LEASE_ANNOTATION]: FREE_LEASE });

    expect(ownIsNewer(stale, own, T0 + 1000)).toBe(true);
    expect(ownIsNewer(stale, own, T0 + OWN_WRITE_HOLD_MS + 1)).toBe(false);
    expect(ownIsNewer(cluster('', { [BATCH_ANNOTATION]: startedText, [BATCH_LEASE_ANNOTATION]: FREE_LEASE }), own, T0 + 1000)).toBe(false);
  });

  it('never holds an own write longer than OWN_WRITE_MAX_MS, even with a list that stays behind', () => {
    const own = ownWrite(cluster('700', {}), {}, T0);

    expect(ownIsNewer(cluster('650', { [BATCH_ANNOTATION]: queuedText }), own, T0 + OWN_WRITE_MAX_MS + 1)).toBe(false);
  });

  it('the list applies every own write to its row at once and lays it over the next list reads', () => {
    expect(list).toContain('clusters = this.withOwnWrites(clusters);\n      this.rows = clusters.map((c) => {');
    // join (Start), the tested swaps (each queue step, Stop) and Clear all remember the answer
    expect(list).toContain('this.remember(key, answer, { batch: recordText(record), lease: FREE_LEASE });');
    expect(list).toContain('this.remember(key, answer, annotation === BATCH_ANNOTATION ?');
    expect(list).toContain('this.remember(r.key, answer, {});');
    const remember = list.slice(list.indexOf('    remember(key, answer, fallback) {'), list.indexOf('/** The applied release of every cluster'));

    expect(remember).toContain('this.rows = this.rows.map(');
    expect(remember).toContain('batch: parseRecord(mine.batch || \'\')');
  });
});

describe('2. a Release not read yet is not "no Release" (L73 obs. 2)', () => {
  const facts = {
    key: 'ns/c1', reachable: true, nodes: [], release: null, target: ref('1.1.0'), dryRunError: undefined, otherBatch: '', rollingOut: '', canRecord: true
  };

  it('leaves the cluster out for that reason, makes no other check and asks for no create', () => {
    const p = batchPreflight({ ...facts, releaseRead: false });

    expect(p.passed).toBe(false);
    expect(p.checks).toEqual([]);
    expect(p.batch.find((c) => c.key === 'releaseRead')).toEqual({
      key: 'releaseRead', passed: false, params: {}
    });
  });

  it('changes nothing when the Release was read (or the caller does not say)', () => {
    const withRead = batchPreflight({
      ...facts, releaseRead: true, dryRunError: ''
    });
    const unsaid = batchPreflight({ ...facts, dryRunError: '' });

    expect(withRead.batch.map((c) => c.key)).toEqual(['reachable', 'notInBatch', 'notRollingOut', 'canRecord']);
    expect(unsaid).toEqual(withRead);
    expect(withRead.checks.length).toBeGreaterThan(0);
  });

  it('an unreachable cluster is left out for that, not for an unread Release', () => {
    const p = batchPreflight({
      ...facts, reachable: false, releaseRead: false
    });

    expect(p.batch.map((c) => c.key)).not.toContain('releaseRead');
    expect(p.batch.find((c) => c.key === 'reachable')?.passed).toBe(false);
  });

  it('the page reads a missing Release before its checks and sends no dry run without it', () => {
    const check = list.slice(list.indexOf('    async checkBatch() {'), list.indexOf('    checkText(c) {'));

    expect(check).toContain('if (reachable && release === undefined) {');
    expect(check).toContain('release = await this.readRelease(r);');
    expect(check).toContain('releaseRead = false;');
    expect(check).toContain('if (reachable && releaseRead) {');
    expect(check).toContain('releaseRead,');
    // the form reads the Releases it lacks when it opens, and offers nothing meanwhile
    const open = list.slice(list.indexOf('    async openBatch() {'), list.indexOf('    closeBatch() {'));

    expect(open).toContain('this.batchReading = reachable.some((r) => this.releases[r.key] === undefined);');
    expect(open).toContain('.filter((r) => this.releases[r.key] === undefined).map(async(r) => {');
    expect(list).toContain('&& !this.batchReading;');
    expect(list).toContain(':disabled="batchReading"');
    expect(list).toContain('data-testid="elemental3-batch-reading"');
  });

  it('says so in words', () => {
    expect(l10n.batch.check.releaseRead.failed).toMatch(/could not be read yet/);
    expect(l10n.batch.check.releaseRead.failed).not.toMatch(/already created|webhook/i);
    ['ok', 'failed', 'unknown'].forEach((v) => expect(typeof l10n.batch.check.releaseRead[v]).toBe('string'));
    expect(l10n.batch.reading).toMatch(/Reading the Release/);
  });
});

describe('3. a long failure reason keeps its end (L73 item 5)', () => {
  const node = 'e3p-l73-c1-md-0-6wdhf-wxqbt';
  // The Lifecycle Manager's message of L73 (address masked); 700+ characters
  const message = `Plan elemental-os-worker-16-1-79-91-e3p-26: node ${ node } fell back from the trial boot of the new operating system to the snapshot it ran before (node ${ node } fell back from the trial boot of OS image registry.example:5000/e3p/base-os-kernel-default:16.1-79.91-e3p.26 (snapshot 2) to snapshot 1 in phase OS: snapshot 2 failed its trial boot: the health check did not hold for 60 s within 900 s (last result: kubelet not ready)). The upgrade stops here and is not retried by itself: the node runs its previous operating system and the nodes that are not upgraded yet are left as they are. Its upgrade job is stopped: nothing cordons, drains or upgrades it again for this release unless a retry is requested. Schedulable again: ${ node }`;

  it('keeps the beginning and the hint at the end, and stays within the limit', () => {
    expect(message.length).toBeGreaterThan(DETAIL_MAX);
    const s = shortenMiddle(message);

    expect(s.length).toBeLessThanOrEqual(DETAIL_MAX);
    expect(s.startsWith('Plan elemental-os-worker-16-1-79-91-e3p-26: node')).toBe(true);
    expect(s.endsWith(`unless a retry is requested. Schedulable again: ${ node }`)).toBe(true);
    expect(s).toContain('nothing cordons, drains or upgrades it again');
    expect(s).toContain(' … ');
    // the old cut lost all of this
    expect(message.slice(0, 500)).not.toContain('unless a retry is requested');
  });

  it('leaves a short reason as it is, and copes with odd input', () => {
    expect(shortenMiddle('drain timed out')).toBe('drain timed out');
    expect(shortenMiddle('')).toBe('');
    expect(shortenMiddle('x'.repeat(2000)).length).toBeLessThanOrEqual(DETAIL_MAX);
    expect(shortenMiddle('a'.repeat(30), 10).length).toBeLessThanOrEqual(10);
  });

  it('the record of a failed member keeps the hint, and the annotation stays small', () => {
    const rel = release('1.1.0', '1.0.0', [{
      type: 'OSUpgraded', status: 'False', reason: 'Failed', message
    }, {
      type: 'Applied', status: 'False', reason: 'Failed', message
    }]);
    const started: BatchRecord = {
      ...queued, state: 'started', startedAt: new Date(T0).toISOString()
    };
    const plan = planStep([{
      key: 'ns/c1', record: started, raw: recordText(started), release: rel
    }], T0 + 60000);

    expect(plan.persist).toHaveLength(1);
    expect(plan.persist[0].next.state).toBe('failed');
    expect(plan.persist[0].next.detail?.endsWith(`Schedulable again: ${ node }`)).toBe(true);
    expect(recordText(plan.persist[0].next).length).toBeLessThan(DETAIL_MAX + 400);
  });

  it('a refused Release write is shortened the same way', async() => {
    let rec = recordText(queued);
    let lease = FREE_LEASE;
    const io: BatchIO = {
      owner: 'p1',
      now:   () => T0,
      read:  async() => [{
        key: 'ns/c1', record: parseRecord(rec) as BatchRecord, raw: rec, release: release('1.0.0', '1.0.0'), lease
      } as MemberView],
      swapRecord: async(key, raw, next) => {
        if (raw !== rec) {
          return false;
        }
        rec = recordText(next);

        return true;
      },
      swapLease: async(key, raw, next) => {
        if (raw !== lease) {
          return false;
        }
        lease = next;

        return true;
      },
      start: async() => {
        throw new Error(`${ 'denied: '.repeat(80) }retry after correcting the registry`);
      },
    };

    await advance(io);
    const r = parseRecord(rec) as BatchRecord;

    expect(r.state).toBe('failed');
    expect(r.detail?.endsWith('retry after correcting the registry')).toBe(true);
    expect((r.detail || '').length).toBeLessThanOrEqual(DETAIL_MAX);
  });

  it('the old cut is gone from the queue', () => {
    expect(read('lib', 'batch.ts')).not.toMatch(/slice\(0, 500\)/);
  });
});

describe('4. the form offers no release already being applied, and says so plainly (L71)', () => {
  const known: ReleaseOption[] = [
    {
      registry: REG, version: '1.0.0', source: 'catalog', lineage: 'rke2', kubernetes: 'v1.37.2+rke2r1'
    },
    {
      registry: REG, version: '1.1.0', source: 'catalog', lineage: 'rke2', kubernetes: 'v1.37.2+rke2r1'
    },
  ];

  it('applyingRef: the target of a Release not applied yet; null once applied or when there is none', () => {
    expect(applyingRef(release('1.1.0', '1.0.0', [{
      type: 'Applied', status: 'False', reason: 'InProgress'
    }]))).toEqual(ref('1.1.0'));
    expect(applyingRef(release('1.1.0', '1.1.0'))).toBeNull();
    expect(applyingRef(null)).toBeNull();
    expect(applyingRef(undefined)).toBeNull();
    expect(applyingRef({ spec: { version: '1.1.0', registry: `oci://${ REG }/` }, status: {} })).toEqual(ref('1.1.0'));
  });

  it('one cluster upgrading to the newest release: nothing is offered, and nothing is "listed below"', () => {
    const c = releaseChoices([{
      key: 'ns/c1', name: 'c1', current: ref('1.0.0'), kubernetes: '', applying: ref('1.1.0')
    }], known);

    expect(c.offered).toEqual([]);
    expect(c.notForAll).toEqual([]);
    expect(c.validForNone).toBe(2);
  });

  it('the same cluster before its upgrade is offered the release (unchanged)', () => {
    const c = releaseChoices([{
      key: 'ns/c1', name: 'c1', current: ref('1.0.0'), kubernetes: '', applying: null
    }], known);

    expect(c.offered.map((o) => o.version)).toEqual(['1.1.0']);
  });

  it('with two clusters, the one being upgraded excludes the release with that reason', () => {
    const c = releaseChoices([{
      key: 'ns/c1', name: 'c1', current: ref('1.0.0'), kubernetes: '', applying: ref('1.1.0')
    }, {
      key: 'ns/c2', name: 'c2', current: ref('1.0.0'), kubernetes: ''
    }], known);

    expect(c.offered).toEqual([]);
    expect(c.notForAll).toEqual([{
      ref:        `${ REG }:1.1.0`,
      version:    '1.1.0',
      validFor:   1,
      excludedBy: [{
        key: 'ns/c1', name: 'c1', blocked: 'beingApplied'
      }]
    }]);
  });

  it('a release of another registry with the same version is not taken for the one being applied', () => {
    const c = releaseChoices([{
      key: 'ns/c1', name: 'c1', current: ref('1.0.0'), kubernetes: '', applying: ref('1.1.0', 'other.example/e3p/rke2-manifest')
    }], known);

    expect(c.offered.map((o) => o.version)).toEqual(['1.1.0']);
  });

  it('the page passes the Release\'s target and picks the text by what is listed', () => {
    expect(list).toContain('applying: applyingRef(this.releases[r.key])');
    expect(list).toContain('t(notForAllText.length ? \'elemental3.batch.noCommon\' : \'elemental3.batch.noneValid\')');
    expect(l10n.batch.noCommon).toMatch(/listed below/);
    expect(l10n.batch.noneValid).not.toMatch(/below/);
    expect(l10n.batch.noneValid).toMatch(/not the one being applied to it already/);
    expect(l10n.release.blocked.beingApplied).toBe('it is being applied to the cluster already');
  });
});

describe('5. the older-Lifecycle-Manager warning names no number of attempts (L71)', () => {
  it('says the chart is reported failed, without "after two attempts"', () => {
    const t = l10n.components.correction.oldLcmWait;

    expect(t).not.toMatch(/two attempts|\d+ attempts/);
    expect(t).toMatch(/\{needed\} or later reports such a chart as failed once its attempts have failed, and its values can then be corrected here\.$/);
  });
});

describe('L73 obs. 4: the lease writes (not changed)', () => {
  it('one timer per page, and one take and one give-back of the lease per step', () => {
    expect([...list.matchAll(/setInterval\(/g)]).toHaveLength(1);
    expect(list).toContain('this.timer = setInterval(() => this.load(), REFRESH_MS);');
    expect(list).toContain('const REFRESH_MS = 15000;');
    const adv = read('lib', 'batch.ts').slice(read('lib', 'batch.ts').indexOf('export async function advance('));

    expect([...adv.slice(0, adv.indexOf('export async function stopBatch(')).matchAll(/io\.swapLease\(/g)]).toHaveLength(2);
  });

  it('Stop still writes only the members that wait (unchanged)', () => {
    const started: BatchRecord = {
      ...queued, state: 'started', order: 0
    };
    const waiting: BatchRecord = { ...queued, order: 1 };
    const out = stopPlan([
      {
        key: 'ns/a', record: started, raw: recordText(started), release: null
      },
      {
        key: 'ns/b', record: waiting, raw: recordText(waiting), release: null
      },
    ], T0);

    expect(out.map((p) => p.key)).toEqual(['ns/b']);
    expect(joinPatch(queued).metadata.annotations[BATCH_LEASE_ANNOTATION]).toBe(FREE_LEASE);
  });
});

describe('version', () => {
  it('is 0.7.27', () => {
    expect(JSON.parse(read('package.json')).version).toBe('0.7.27');
  });
});
