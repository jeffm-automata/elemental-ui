/**
 * Upgrade many clusters in one action (C63, J-UPGRADE-08), step 1 of design/clusterclass.md section 10: in the
 * extension, no controller.
 *
 * Where the state lives: one annotation on each member's Cluster API Cluster on the management cluster
 * (`elemental.suse.com/upgrade-batch`, a small JSON record: batch id, target, order, how many at once, what to do on a
 * failure, and the member's own state). A tenant may patch its Clusters: no new right, no new kind. Every page of the
 * cluster list that is open reads the records and moves the queue; a reload, another tab or another user's page goes on
 * where the last one stopped. One more annotation (`…/upgrade-batch-lease`) on every member is a short lease, so that
 * two open pages do not both start clusters and go over the limit: only the page holding it starts anything, and a
 * lease of a closed page runs out after LEASE_MS.
 *
 * What a member's state is after its start comes from its Release in the workload cluster (lib/release.ts): applied,
 * failed (the Lifecycle Manager gave up), held by the Lifecycle Manager's own checks, or running. The upgrade itself is
 * the same write as on the cluster page (lib/upgrade.ts).
 *
 * The limit of this design: the queue moves only while a page of the cluster list is open somewhere. Clusters that have
 * started finish by themselves (the Lifecycle Manager in each cluster does the work); clusters that wait, wait.
 */
import {
  OfferedRelease, PreflightCheck, ReleaseOption, ReleaseRef, clusterPreflight, manifestRef, nodeFacts,
  offeredReleases, parseManifestRef, preflight, preflightPassed, upgradeFailure, upgradeState
} from './release';
import { currentKubernetes, currentLineage, pickedRelease } from './catalog';

export const BATCH_ANNOTATION = 'elemental.suse.com/upgrade-batch';
export const BATCH_LEASE_ANNOTATION = 'elemental.suse.com/upgrade-batch-lease';

/** How many clusters upgrade at the same time when the user does not say (design/clusterclass.md section 10; C62) */
export const DEFAULT_CONCURRENCY = 1;
/** A member that was started and whose Release does not name the target after this long failed (the write was lost) */
export const START_GRACE_MS = 2 * 60 * 1000;
/** The Lifecycle Manager's checks hold a started member longer than this: a failure for the batch */
export const PREFLIGHT_HOLD_MS = 10 * 60 * 1000;
/** A page's lease on the queue runs out after this (a closed tab does not block the others for longer) */
export const LEASE_MS = 60 * 1000;
export const FREE_LEASE = 'free 0';

export type OnFailure = 'stop' | 'continue';
/** What the record says. `applied` and `failed` are written once seen, so a later change of the Release does not rewrite them. */
export type RecordState = 'queued' | 'started' | 'applied' | 'failed' | 'stopped';

export interface BatchRecord {
  v: 1;
  id: string;
  /** Manifest reference of the target release (registry:version) */
  target: string;
  /** Position in the queue, from 0 */
  order: number;
  /** Members when the batch was made (a member that cannot be read any more is told from one that never was) */
  total: number;
  /** How many members upgrade at the same time */
  limit: number;
  onFailure: OnFailure;
  state: RecordState;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** Code: why the member failed or was stopped */
  reason?: string;
  /** The cluster's or the API server's message, or the members whose failure stopped this one */
  detail?: string;
}

/** A record from the annotation's text; null when there is none or it is not one of ours. */
export function parseRecord(text: string | undefined | null): BatchRecord | null {
  if (!text) {
    return null;
  }
  try {
    const r = JSON.parse(text);

    if (r?.v !== 1 || !r.id || !parseManifestRef(r.target) || !Number.isInteger(r.order) || !['queued', 'started', 'applied', 'failed', 'stopped'].includes(r.state)) {
      return null;
    }

    return {
      ...r, limit: Math.max(1, Number(r.limit) || DEFAULT_CONCURRENCY), onFailure: r.onFailure === 'continue' ? 'continue' : 'stop'
    };
  } catch (e) {
    return null;
  }
}

/** The annotation's text of a record: fixed key order, so equal records give equal text (the JSON patch tests the text). */
export function recordText(r: BatchRecord): string {
  const keys: (keyof BatchRecord)[] = ['v', 'id', 'target', 'order', 'total', 'limit', 'onFailure', 'state', 'createdAt', 'startedAt', 'endedAt', 'reason', 'detail'];
  const out: Record<string, any> = {};

  keys.forEach((k) => {
    if (r[k] !== undefined && r[k] !== '') {
      out[k] = r[k];
    }
  });

  return JSON.stringify(out);
}

/** True while the member still belongs to a running batch: it may not be put into another one. */
export function isActive(r: BatchRecord | null): boolean {
  return !!r && (r.state === 'queued' || r.state === 'started');
}

/** A new batch id: time and a random part, short enough for a label in the page */
export function newBatchId(now: number, random: () => number = Math.random): string {
  return `b${ now.toString(36) }${ Math.floor(random() * 1296).toString(36).padStart(2, '0') }`;
}

/** The records of a new batch, in the order given; `limit` is kept between 1 and the number of clusters. */
export function newBatch(keys: string[], target: ReleaseRef, limit: number, onFailure: OnFailure, now: number, id: string): { key: string; record: BatchRecord }[] {
  const n = keys.length;
  const at = new Date(now).toISOString();
  const lim = Math.min(Math.max(1, Math.floor(Number(limit) || DEFAULT_CONCURRENCY)), Math.max(1, n));

  return keys.map((key, order) => ({
    key,
    record: {
      v: 1, id, target: manifestRef(target), order, total: n, limit: lim, onFailure: onFailure === 'continue' ? 'continue' : 'stop', state: 'queued', createdAt: at
    }
  }));
}

// ---- Which releases can be offered for the selected clusters ----

export interface ClusterReleaseFacts {
  key: string;
  name: string;
  /** The release the cluster runs (the Lifecycle Manager's applied release, else what it was created from); null when unknown */
  current: ReleaseRef | null;
  /** The lowest Kubernetes version a node runs; '' when not known (the catalog's word on the current release is used then) */
  kubernetes: string;
}

export interface NotForAll {
  ref: string;
  version: string;
  /** Selected clusters this release is valid for */
  validFor: number;
  /** The selected clusters it is not valid for, each with the reason (lib/release.ts offeredReleases) */
  excludedBy: { key: string; name: string; blocked: Exclude<OfferedRelease['blocked'], ''> }[];
}

/**
 * Releases valid for every selected cluster, by the very rule the cluster page uses (offeredReleases, per cluster).
 * A release valid for some of them only is not offered; it is returned in `notForAll` with, per cluster that excludes
 * it, the reason, so the page can say which cluster to leave out to be offered it. Releases valid for none are counted.
 */
export function releaseChoices(clusters: ClusterReleaseFacts[], known: ReleaseOption[]): { offered: ReleaseOption[]; notForAll: NotForAll[]; validForNone: number } {
  if (!clusters.length) {
    return {
      offered: [], notForAll: [], validForNone: 0
    };
  }
  const perCluster = clusters.map((c) => {
    const kube = c.kubernetes || currentKubernetes(c.current, known);
    const offered = offeredReleases(known, c.current, currentLineage(c.current, known), kube);

    return { c, byRef: new Map(offered.map((o) => [manifestRef(o), o])) };
  });
  const all = offeredReleases(known, null);
  const offered: ReleaseOption[] = [];
  const notForAll: NotForAll[] = [];
  let validForNone = 0;

  all.forEach((o) => {
    const ref = manifestRef(o);
    const excludedBy: NotForAll['excludedBy'] = [];

    perCluster.forEach(({ c, byRef }) => {
      const blocked = byRef.get(ref)?.blocked;

      if (blocked) {
        excludedBy.push({
          key: c.key, name: c.name, blocked
        });
      }
    });
    if (!excludedBy.length) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { blocked, ...option } = o;

      offered.push(option);
    } else if (excludedBy.length < clusters.length) {
      notForAll.push({
        ref, version: o.version, validFor: clusters.length - excludedBy.length, excludedBy
      });
    } else {
      validForNone++;
    }
  });

  return {
    offered, notForAll, validForNone
  };
}

// ---- Pre-flight of each selected cluster, before the start ----

export interface BatchCheck {
  key: 'reachable' | 'notInBatch' | 'notRollingOut' | 'canRecord';
  passed: boolean | null;
  params: Record<string, any>;
}

export interface BatchPreflight {
  key: string;
  /** The cluster page's checks (lib/release.ts preflight), with the same texts */
  checks: PreflightCheck[];
  /** Checks of the batch: Rancher reaches the cluster, it is in no other running batch, it is not being rolled out */
  batch: BatchCheck[];
  passed: boolean;
}

export interface BatchPreflightFacts {
  key: string;
  /** Rancher reaches the cluster through its proxy */
  reachable: boolean;
  /** The workload cluster's nodes; null when they could not be read */
  nodes: any[] | null;
  release: any;
  target: ReleaseRef | null;
  /** The answer of the server-side dry run of the very write (lib/upgrade.ts): undefined = not asked yet, '' = accepted */
  dryRunError?: string;
  /** The release the cluster was created from (while it has no Release) */
  createdVersion?: string;
  /** undefined: the picker does not read the catalog; null: the catalog does not hold the target */
  catalogEntry?: ReleaseOption | null;
  /** Id of another running batch the cluster is in; '' when none */
  otherBatch: string;
  /** For a cluster made from a template: what is being rolled out ('' when nothing; lib/restore.ts rolloutRunning) */
  rollingOut: string;
  /** false: the user may not patch this Cluster, so its place in the queue cannot be recorded; undefined: not known */
  canRecord?: boolean;
}

/** Whether a selected cluster can be put into the batch, and why not. */
export function batchPreflight(f: BatchPreflightFacts): BatchPreflight {
  const checks = preflight(f.reachable ? (f.nodes ? nodeFacts(f.nodes) : null) : null, f.release, f.target, f.dryRunError, f.createdVersion, undefined, f.catalogEntry);
  const batch: BatchCheck[] = [
    {
      key: 'reachable', passed: f.reachable, params: {}
    },
    {
      key: 'notInBatch', passed: !f.otherBatch, params: { batch: f.otherBatch }
    },
    {
      key: 'notRollingOut', passed: !f.rollingOut, params: { what: f.rollingOut }
    },
    {
      key: 'canRecord', passed: f.canRecord === undefined ? null : f.canRecord, params: {}
    },
  ];

  return {
    key: f.key, checks, batch, passed: batch.every((c) => c.passed !== false) && preflightPassed(checks)
  };
}

/** The catalog's entry for the target, as the cluster page takes it (undefined when the picker does not use the catalog) */
export function catalogEntryFor(known: ReleaseOption[], fromCatalog: boolean, target: ReleaseRef | null): ReleaseOption | null | undefined {
  if (!fromCatalog) {
    return undefined;
  }
  const e = pickedRelease(known, target);

  return e && e.source === 'catalog' ? e : null;
}

// ---- Where each member stands ----

export type MemberPhase = 'queued' | 'starting' | 'running' | 'retrying' | 'held' | 'unknown' | 'applied' | 'failed' | 'stopped';

export interface MemberView {
  key: string;
  record: BatchRecord;
  /** The annotation's text as read (the JSON patch tests it) */
  raw: string;
  /** The member's Release; null when the cluster has none, undefined when it could not be read */
  release: any;
  /** The lease annotation's text on this member's Cluster; undefined when it has none */
  lease?: string;
}

export interface MemberStatus {
  phase: MemberPhase;
  /** Code of the reason for failed and stopped (and of held: preflight) */
  reason: string;
  detail: string;
  /** Takes one of the `limit` places */
  occupies: boolean;
  terminal: boolean;
}

function since(iso: string | undefined, now: number): number {
  const t = Date.parse(iso || '');

  return Number.isNaN(t) ? 0 : now - t;
}

/** Whether the Release names the target */
function namesTarget(release: any, target: ReleaseRef): boolean {
  const reg = `${ release?.spec?.registry || '' }`.replace(/^oci:\/\//, '').replace(/\/+$/, '');

  return `${ release?.spec?.version || '' }` === target.version && (!reg || reg === target.registry);
}

export function memberStatus(m: MemberView, now: number): MemberStatus {
  const r = m.record;
  const s = (phase: MemberPhase, occupies: boolean, reason = '', detail = ''): MemberStatus => ({
    phase, occupies, reason, detail, terminal: ['applied', 'failed', 'stopped'].includes(phase)
  });

  if (r.state === 'queued') {
    return s('queued', false);
  }
  if (r.state === 'stopped' || r.state === 'failed' || r.state === 'applied') {
    return s(r.state, false, r.reason || '', r.detail || '');
  }
  // started
  const target = parseManifestRef(r.target) as ReleaseRef;
  const age = since(r.startedAt, now);

  if (m.release === undefined) {
    // Not readable now (a control plane node restarts during an upgrade): still upgrading as far as we know
    return s('unknown', true);
  }
  if (!m.release || !namesTarget(m.release, target)) {
    if (age < START_GRACE_MS) {
      return s('starting', true);
    }

    // The page that started it was closed before the write, or somebody changed the Release since
    return s('failed', false, 'notWritten', m.release ? `${ m.release.spec?.version || '' }` : '');
  }
  const state = upgradeState(m.release);

  if (state === 'applied') {
    return s('applied', false);
  }
  const failure = upgradeFailure(m.release);

  if (failure.retrying) {
    return s('retrying', true, '', failure.message);
  }
  if (state === 'failed') {
    return s('failed', false, 'upgradeFailed', failure.message);
  }
  const pf = clusterPreflight(m.release);

  if (pf.blocked) {
    return age > PREFLIGHT_HOLD_MS ? s('failed', false, 'preflightHeld', pf.summary) : s('held', true, 'preflight', pf.summary);
  }

  return s('running', true);
}

export interface StepPlan {
  /** Records to rewrite: outcomes seen for the first time, and members that will not be started */
  persist: { key: string; raw: string; next: BatchRecord }[];
  /** Members to start now, in order */
  start: string[];
}

/** One step of the queue: what to record and what to start, from what was read. Pure. */
export function planStep(members: MemberView[], now: number): StepPlan {
  const at = new Date(now).toISOString();
  const persist: StepPlan['persist'] = [];
  const sorted = [...members].sort((a, b) => a.record.order - b.record.order);
  const statuses = sorted.map((m) => ({ m, st: memberStatus(m, now) }));

  statuses.forEach(({ m, st }) => {
    if (m.record.state === 'started' && (st.phase === 'applied' || st.phase === 'failed')) {
      persist.push({
        key:  m.key,
        raw:  m.raw,
        next: {
          ...m.record, state: st.phase, endedAt: at, reason: st.reason || undefined, detail: (st.detail || '').slice(0, 500) || undefined
        }
      });
    }
  });
  if (!sorted.length) {
    return { persist, start: [] };
  }
  const head = sorted[0].record;
  const failed = statuses.filter(({ st }) => st.phase === 'failed').map(({ m }) => m.key);
  const queued = statuses.filter(({ st }) => st.phase === 'queued').map(({ m }) => m);

  if (head.onFailure === 'stop' && failed.length) {
    queued.forEach((m) => persist.push({
      key:  m.key,
      raw:  m.raw,
      next: {
        ...m.record, state: 'stopped', endedAt: at, reason: 'failure', detail: failed.join(', ')
      }
    }));

    return { persist, start: [] };
  }
  const busy = statuses.filter(({ st }) => st.occupies).length;
  const slots = Math.max(0, head.limit - busy);

  return { persist, start: queued.slice(0, slots).map((m) => m.key) };
}

/** Stop the batch: every member that has not started is stopped. Started ones go on (the Lifecycle Manager finishes them). */
export function stopPlan(members: MemberView[], now: number): StepPlan['persist'] {
  const at = new Date(now).toISOString();

  return members.filter((m) => m.record.state === 'queued').map((m) => ({
    key:  m.key,
    raw:  m.raw,
    next: {
      ...m.record, state: 'stopped', endedAt: at, reason: 'byUser'
    }
  }));
}

// ---- The step, with its reads and writes ----

/** What the step needs from the page (the page talks to Rancher; the tests give a simulation). */
export interface BatchIO {
  now(): number;
  /** Who this page is, for the lease */
  owner: string;
  /** The members of the batch as they are now: each Cluster's records and its Release */
  read(): Promise<MemberView[]>;
  /** Rewrite a member's record if its text is still `raw` (JSON patch with a test); false when it changed in between */
  swapRecord(key: string, raw: string, next: BatchRecord): Promise<boolean>;
  /** Rewrite the lease annotation of a member if its text is still `raw`; false when it changed in between */
  swapLease(key: string, raw: string, next: string): Promise<boolean>;
  /** The upgrade of one member: the same Release write as the cluster page (lib/upgrade.ts). Rejects with the refusal. */
  start(key: string, target: ReleaseRef, release: any): Promise<void>;
}

export interface StepResult {
  /** 'leased': another page holds the queue now; 'empty': no member visible */
  skipped?: 'leased' | 'empty';
  started: string[];
  refused: { key: string; error: string }[];
  persisted: string[];
}

function leaseOf(text: string | undefined): { owner: string; until: number } {
  const [owner, until] = `${ text || FREE_LEASE }`.split(' ');

  return { owner: owner || 'free', until: Number(until) || 0 };
}

/** The member whose Cluster holds the lease: the first in the queue that can be read (all pages read the same) */
export function anchorOf(members: MemberView[]): MemberView | undefined {
  return [...members].sort((a, b) => a.record.order - b.record.order)[0];
}

/**
 * One step of the queue: take the lease, read again, record outcomes, start what the limit allows, give the lease back.
 * A member whose start is refused fails (the refusal is recorded) and, with onFailure 'stop', nothing more is started.
 * One member's failure never touches the others that have started.
 */
export async function advance(io: BatchIO): Promise<StepResult> {
  const out: StepResult = {
    started: [], refused: [], persisted: []
  };
  let members = await io.read();
  let anchor = anchorOf(members);

  if (!anchor) {
    return { ...out, skipped: 'empty' };
  }
  const held = leaseOf(anchor.lease);
  const now = io.now();

  if (held.owner !== 'free' && held.owner !== io.owner && held.until > now) {
    return { ...out, skipped: 'leased' };
  }
  const mine = `${ io.owner } ${ now + LEASE_MS }`;

  if (!(await io.swapLease(anchor.key, anchor.lease ?? FREE_LEASE, mine))) {
    return { ...out, skipped: 'leased' };
  }
  try {
    // What another page did before we held the lease is seen now
    members = await io.read();
    anchor = anchorOf(members) || anchor;
    const plan = planStep(members, io.now());

    for (const p of plan.persist) {
      if (await io.swapRecord(p.key, p.raw, p.next)) {
        out.persisted.push(p.key);
      }
    }
    for (const key of plan.start) {
      const m = members.find((x) => x.key === key) as MemberView;
      const target = parseManifestRef(m.record.target) as ReleaseRef;
      const startedAt = new Date(io.now()).toISOString();
      const next: BatchRecord = {
        ...m.record, state: 'started', startedAt
      };

      // Busy with another upgrade (started on the cluster page while it waited): not started over it
      if (m.release && ['pending', 'inProgress'].includes(upgradeState(m.release)) && !namesTarget(m.release, target)) {
        const failed: BatchRecord = {
          ...m.record, state: 'failed', endedAt: startedAt, reason: 'busy', detail: `${ m.release.spec?.version || '' }`
        };

        if (await io.swapRecord(key, m.raw, failed)) {
          out.refused.push({ key, error: 'busy' });
        }
        if (m.record.onFailure === 'stop') {
          break;
        }
        continue;
      }
      if (!(await io.swapRecord(key, m.raw, next))) {
        continue;
      }
      try {
        await io.start(key, target, m.release);
        out.started.push(key);
      } catch (e: any) {
        const error = `${ e?.message || e || '' }`.slice(0, 500);

        await io.swapRecord(key, recordText(next), {
          ...next, state: 'failed', endedAt: new Date(io.now()).toISOString(), reason: 'writeRefused', detail: error
        });
        out.refused.push({ key, error });
        if (m.record.onFailure === 'stop') {
          break;
        }
      }
    }
  } finally {
    await io.swapLease(anchor.key, mine, FREE_LEASE);
  }

  return out;
}

/** Stop a batch: the members not started are recorded as stopped. Returns the members stopped. */
export async function stopBatch(io: BatchIO): Promise<string[]> {
  const members = await io.read();
  const done: string[] = [];

  for (const p of stopPlan(members, io.now())) {
    if (await io.swapRecord(p.key, p.raw, p.next)) {
      done.push(p.key);
    }
  }

  return done;
}

// ---- What the list shows ----

export interface BatchSummary {
  id: string;
  target: string;
  limit: number;
  onFailure: OnFailure;
  total: number;
  /** Members the page can read now */
  visible: number;
  counts: Record<MemberPhase, number>;
  /** No member is queued or upgrading */
  done: boolean;
  /** Stopped by the user, or by the failure of these members */
  stoppedBy: '' | 'byUser' | 'failure';
  failedKeys: string[];
}

/** The batches the list's members belong to, newest first. */
export function summaries(members: MemberView[], now: number): BatchSummary[] {
  const ids = [...new Set(members.map((m) => m.record.id))];

  return ids.map((id) => {
    const mine = members.filter((m) => m.record.id === id).sort((a, b) => a.record.order - b.record.order);
    const head = mine[0].record;
    const counts = {
      queued: 0, starting: 0, running: 0, retrying: 0, held: 0, unknown: 0, applied: 0, failed: 0, stopped: 0
    } as Record<MemberPhase, number>;
    const failedKeys: string[] = [];
    let stoppedBy: BatchSummary['stoppedBy'] = '';

    mine.forEach((m) => {
      const st = memberStatus(m, now);

      counts[st.phase]++;
      if (st.phase === 'failed') {
        failedKeys.push(m.key);
      }
      if (st.phase === 'stopped' && (st.reason === 'byUser' || st.reason === 'failure')) {
        stoppedBy = stoppedBy || st.reason;
      }
    });

    return {
      id,
      target:    head.target,
      limit:     head.limit,
      onFailure: head.onFailure,
      total:     head.total,
      visible:   mine.length,
      counts,
      done:      mine.every((m) => memberStatus(m, now).terminal),
      stoppedBy,
      failedKeys,
    };
  }).sort((a, b) => b.id.localeCompare(a.id));
}

/** JSON patch that rewrites one annotation of an object if its text is still `raw` */
export function annotationSwap(annotation: string, raw: string, next: string): any[] {
  const path = `/metadata/annotations/${ annotation.replace(/~/g, '~0').replace(/\//g, '~1') }`;

  return [{
    op: 'test', path, value: raw
  }, {
    op: 'replace', path, value: next
  }];
}

/** Merge patch that puts a member into a new batch: its record and a free lease */
export function joinPatch(record: BatchRecord): any {
  return { metadata: { annotations: { [BATCH_ANNOTATION]: recordText(record), [BATCH_LEASE_ANNOTATION]: FREE_LEASE } } };
}

/** Merge patch that removes a finished batch's annotations from a member */
export function clearPatch(): any {
  return { metadata: { annotations: { [BATCH_ANNOTATION]: null, [BATCH_LEASE_ANNOTATION]: null } } };
}
