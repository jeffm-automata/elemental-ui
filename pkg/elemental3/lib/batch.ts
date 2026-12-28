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
  OfferedRelease, PreflightCheck, ReleaseOption, ReleaseRef, appliedVersion, clusterPreflight, manifestRef, nodeFacts,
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
/** Longest reason kept in a record (the annotation stays small); a longer one loses its middle, not its end (C70) */
export const DETAIL_MAX = 500;

/**
 * C70 (L73 observation 5): a reason longer than `max` keeps its beginning (what failed, on which node) and its end (the
 * Lifecycle Manager's hint what to do, which comes last) and loses the middle, marked by " … ". Cut at spaces where
 * one is near. The full text stays in the cluster's Release and is shown on the cluster page.
 */
export function shortenMiddle(text: string, max = DETAIL_MAX): string {
  const t = `${ text || '' }`;

  if (t.length <= max) {
    return t;
  }
  const mark = ' … ';
  const room = Math.max(2, max - mark.length);
  const headLen = Math.floor(room * 0.4);
  let head = t.slice(0, headLen);
  let tail = t.slice(t.length - (room - headLen));
  const headSpace = head.lastIndexOf(' ');
  const tailSpace = tail.indexOf(' ');

  if (headSpace > headLen * 0.75) {
    head = head.slice(0, headSpace);
  }
  if (tailSpace > -1 && tailSpace < tail.length * 0.25) {
    tail = tail.slice(tailSpace + 1);
  }

  return `${ head.trimEnd() }${ mark }${ tail.trimStart() }`;
}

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
  /** C70: the release the cluster's Release names and that is not applied yet (being applied, or failed); not offered again */
  applying?: ReleaseRef | null;
}

/** Why a release is not offered for one selected cluster: the cluster page's reasons, and the release being applied to it */
export type BatchBlocked = Exclude<OfferedRelease['blocked'], ''> | 'beingApplied';

/** C70 (L71): the release a cluster's Release names while the Lifecycle Manager has not applied it; null when none */
export function applyingRef(release: any): ReleaseRef | null {
  const version = `${ release?.spec?.version || '' }`;

  if (!version || appliedVersion(release) === version) {
    return null;
  }

  return { registry: `${ release?.spec?.registry || '' }`.replace(/^oci:\/\//, '').replace(/\/+$/, ''), version };
}

function sameRelease(a: ReleaseRef, b: ReleaseRef): boolean {
  return a.version === b.version && (!a.registry || !b.registry || a.registry === b.registry);
}

export interface NotForAll {
  ref: string;
  version: string;
  /** Selected clusters this release is valid for */
  validFor: number;
  /** The selected clusters it is not valid for, each with the reason (lib/release.ts offeredReleases) */
  excludedBy: { key: string; name: string; blocked: BatchBlocked }[];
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
      const blocked: BatchBlocked | '' | undefined = byRef.get(ref)?.blocked || (c.applying && sameRelease(c.applying, o) ? 'beingApplied' : '');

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
  key: 'reachable' | 'releaseRead' | 'notInBatch' | 'notRollingOut' | 'canRecord';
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
  /**
   * C70 (L73 observation 2): false when the cluster's Release could not be read yet. Its checks are then not made: "not
   * read" is not "no Release" (that would ask for a create, which the webhook refuses when a Release exists).
   */
  releaseRead?: boolean;
}

/** Whether a selected cluster can be put into the batch, and why not. */
export function batchPreflight(f: BatchPreflightFacts): BatchPreflight {
  const unread = f.reachable && f.releaseRead === false;
  const checks = unread ? [] : preflight(f.reachable ? (f.nodes ? nodeFacts(f.nodes) : null) : null, f.release, f.target, f.dryRunError, f.createdVersion, undefined, f.catalogEntry);
  const batch: BatchCheck[] = [
    {
      key: 'reachable', passed: f.reachable, params: {}
    },
    ...(unread ? [{
      key: 'releaseRead' as const, passed: false, params: {}
    }] : []),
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
    // C72: a node kept the Kubernetes phase waiting longer than its limit (Lifecycle Manager 0.3.1-e3p.39); the cluster
    // page offers "Try again", and the upgrade goes on by itself when the node is back
    return s('failed', false, failure.nodeTimeout ? 'kubernetesNodeTimeout' : 'upgradeFailed', failure.message);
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
          ...m.record, state: st.phase, endedAt: at, reason: st.reason || undefined, detail: shortenMiddle(st.detail || '') || undefined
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

/** Reasons of a recorded failure of the upgrade itself (the Lifecycle Manager reported it), as opposed to the queue's */
const UPGRADE_FAILURE_REASONS = ['upgradeFailed', 'kubernetesNodeTimeout'];

/**
 * C72: what became of a member recorded as failed by its upgrade, from its Release as read now. The record stays (it is
 * the batch's history, and the queue went on or stopped because of it), but the cell says when the upgrade has gone on
 * since: after "Try again" on the cluster page, or by itself after a Kubernetes time limit when the node came back.
 * '' when nothing changed, the Release was not read, or it names another release.
 */
export function laterState(m: MemberView): '' | 'running' | 'applied' {
  const r = m.record;

  if (r.state !== 'failed' || !UPGRADE_FAILURE_REASONS.includes(r.reason || '') || !m.release) {
    return '';
  }
  const target = parseManifestRef(r.target) as ReleaseRef;

  if (!target || !namesTarget(m.release, target)) {
    return '';
  }
  const state = upgradeState(m.release);

  if (state === 'applied') {
    return 'applied';
  }

  return state === 'inProgress' || state === 'pending' ? 'running' : '';
}

/**
 * C72 (L75 observation 2): the phase a row shows. While the page's Stop is being written, a member that waits shows
 * 'stopping' at once, not after the reads and writes of Stop (L75: 18.6 s with slow Release reads).
 */
export function shownPhase(st: MemberStatus, stopping: boolean): MemberPhase | 'stopping' {
  return stopping && st.phase === 'queued' ? 'stopping' : st.phase;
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

export interface ReadOptions {
  /** Read each member's Release too (default true) */
  releases?: boolean;
}

/** What the step needs from the page (the page talks to Rancher; the tests give a simulation). */
export interface BatchIO {
  now(): number;
  /** Who this page is, for the lease */
  owner: string;
  /**
   * The members of the batch as they are now: each Cluster's records and its Release. With `releases: false` the
   * Releases are not read (each member's `release` is then undefined): Stop needs only the records (C72).
   */
  read(opts?: ReadOptions): Promise<MemberView[]>;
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
        const error = shortenMiddle(`${ e?.message || e || '' }`);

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
  // C72: only the records are read again, not the Releases. stopPlan stops the members that are queued, which the
  // record alone says, and the tested patch needs the record's text as it is now (another page may have started a
  // member since this list was read). The Release of a member plays no part in it, and reading it went through the
  // cluster (L75: Stop waited 18.6 s for a slow Release read before it wrote).
  const members = await io.read({ releases: false });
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

// ---- C70 (L73 observation 1): the page shows its own writes at once ----

/** A write of this page to a member's Cluster: the batch annotations as the answer of the PATCH had them */
export interface OwnWrite {
  /** resourceVersion of the Cluster after the write; '' when the answer did not say */
  rv: string;
  at: number;
  /** The annotations' texts after the write; undefined when the annotation is gone */
  batch?: string;
  lease?: string;
}

/** An own write is shown over a list that has not caught up for at most this long (when versions cannot be compared) */
export const OWN_WRITE_HOLD_MS = 30 * 1000;
/** ... and never longer than this */
export const OWN_WRITE_MAX_MS = 2 * 60 * 1000;

/**
 * What this page wrote, from the PATCH's answer (the Cluster after the write). When the answer holds no object, the
 * values the page meant to write (`fallback`) are taken.
 */
export function ownWrite(answer: any, fallback: { batch?: string; lease?: string }, now: number): OwnWrite {
  if (answer?.metadata) {
    const a = answer.metadata.annotations || {};

    return {
      rv: `${ answer.metadata.resourceVersion || '' }`, at: now, batch: a[BATCH_ANNOTATION], lease: a[BATCH_LEASE_ANNOTATION]
    };
  }

  return {
    rv: '', at: now, batch: fallback.batch, lease: fallback.lease
  };
}

function rvCompare(a: string, b: string): number {
  if (a.length !== b.length) {
    return a.length - b.length;
  }

  return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * Whether the page's own write is newer than the Cluster as a list read it. Rancher's list can answer with the object
 * as it was before the write for some seconds (L73: 5 to 20 s). Kubernetes' resourceVersions are compared when both
 * are numbers (etcd revisions); otherwise the own write counts while the listed annotations differ from it, for
 * OWN_WRITE_HOLD_MS. A write of another page after ours has a higher resourceVersion and wins.
 */
export function ownIsNewer(listed: any, own: OwnWrite | undefined, now: number): boolean {
  if (!own || now - own.at > OWN_WRITE_MAX_MS) {
    return false;
  }
  const rv = `${ listed?.metadata?.resourceVersion || '' }`;

  if (/^\d+$/.test(rv) && /^\d+$/.test(own.rv)) {
    return rvCompare(own.rv, rv) > 0;
  }
  const a = listed?.metadata?.annotations || {};

  if (a[BATCH_ANNOTATION] === own.batch && a[BATCH_LEASE_ANNOTATION] === own.lease) {
    return false;
  }

  return now - own.at < OWN_WRITE_HOLD_MS;
}

/** The listed Cluster with the batch annotations of the own write (a copy; nothing else of the object is changed) */
export function withOwnWrite(listed: any, own: OwnWrite): any {
  const annotations = { ...(listed?.metadata?.annotations || {}) };

  [[BATCH_ANNOTATION, own.batch], [BATCH_LEASE_ANNOTATION, own.lease]].forEach(([k, v]) => {
    if (v === undefined) {
      delete annotations[k as string];
    } else {
      annotations[k as string] = v;
    }
  });

  return { ...listed, metadata: { ...(listed?.metadata || {}), annotations } };
}
