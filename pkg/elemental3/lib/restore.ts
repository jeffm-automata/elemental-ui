/**
 * Restore of a cluster's etcd from a snapshot (manage journey 04): in place, with the control plane intact,
 * and after the loss of every control plane machine, from the S3 store (the control plane is rebuilt).
 *
 * The work is done by a controller on the management cluster; this page creates ONE object for it,
 * `EtcdRestore` (etcdrestore.e3p.io/v1alpha1) in the namespace of the Cluster, and shows the object's
 * status. Because the object lives on the management cluster, its status can be read while the API of
 * the cluster that is being restored is away, and after the page is loaded again.
 *
 * Everything the page knows about the shape of that object is in this file: the request it writes
 * (`restoreRequest`), what it reads from the status (`restoreViews`), and the sentences of the backend it
 * recognises (`failureOutcome`). A change of the object is a change here.
 */
import { ApiRef } from './objects';
import { SnapshotRow, validSnapshotName } from './manage';

export const RESTORE_API: ApiRef = {
  group: 'etcdrestore.e3p.io', version: 'v1alpha1', resource: 'etcdrestores', kind: 'EtcdRestore'
};

export const RESTORE_CREATED_BY = 'elemental.suse.com/created-by';

/** Phases the backend goes through, in order. Succeeded and Failed are final: an object is never run twice. */
export const RESTORE_PHASES = ['Validating', 'Arming', 'Restoring', 'Verifying'];
/** Phases of a restore that rebuilds a lost control plane: the control plane provider does the middle one */
export const REBUILD_PHASES = ['Validating', 'Rebuilding', 'Verifying'];
const FINAL = ['Succeeded', 'Failed'];

/** Seconds after which a request without any status is reported as not picked up by the controller */
export const PICKUP_SECONDS = 90;

/** Name of a restore object: unique per request, a DNS label of at most 63 characters */
export function restoreName(clusterName: string, stamp: string): string {
  const tail = `-restore-${ stamp }`.toLowerCase().replace(/[^a-z0-9-]/g, '');

  return `${ clusterName.slice(0, 63 - tail.length).replace(/-+$/, '') }${ tail }`;
}

/**
 * The request: restore `clusterName` to the snapshot of one row of the list. A row that is a file on a
 * node asks for that file (`local`), a row in the bucket for the object (`s3`); the backend never has to
 * guess which of the two the user clicked. Throws for a name that is not a plain snapshot name.
 */
export function restoreRequest(clusterName: string, namespace: string, row: { name: string; s3: boolean }, stamp: string, controlPlaneLost = false): any {
  if (!validSnapshotName(row.name)) {
    throw new Error(`not a snapshot name: ${ row.name }`);
  }
  // A lost control plane has no node files: only the bucket can be the source
  if (controlPlaneLost && !row.s3) {
    throw new Error('a lost control plane can only be rebuilt from a snapshot in the S3 bucket');
  }

  return {
    apiVersion: `${ RESTORE_API.group }/${ RESTORE_API.version }`,
    kind:       RESTORE_API.kind,
    metadata:   {
      name: restoreName(clusterName, stamp), namespace, labels: { [RESTORE_CREATED_BY]: 'elemental3-ui' }
    },
    // controlPlaneLost is the user's statement that every control plane machine, or its etcd data, is lost. The
    // backend looks at it only when the API of the cluster does not answer.
    spec: {
      clusterName, snapshotName: row.name, source: row.s3 ? 's3' : 'local', ...(controlPlaneLost ? { controlPlaneLost: true } : {})
    },
  };
}

export type RestoreState = 'requested' | 'running' | 'succeeded' | 'failed';

/**
 * What a failed restore left behind, in the backend's own words:
 * - unchanged: it failed before any server was stopped ("Nothing on the cluster was changed.")
 * - dataFromBefore: the servers were stopped, the restore did not happen, and the cluster runs again with the
 *   data it had ("The cluster runs with the data from before.")
 * - restoredIncomplete: etcd WAS restored from the snapshot, but not every node came back
 * Of a restore that rebuilds a lost control plane:
 * - refused: the control plane provider did not rebuild, because its checks did not confirm the loss; nothing changed
 * - rebuildFailed: the control plane was not rebuilt; the machines from before may be deleted already
 * - rebuiltIncomplete: the control plane WAS rebuilt from the snapshot, but not every node came back
 * - unknown: the backend did not say
 */
export type FailureOutcome = '' | 'unchanged' | 'dataFromBefore' | 'restoredIncomplete' | 'refused' | 'rebuildFailed' | 'rebuiltIncomplete' | 'unknown';

export function failureOutcome(message: string): FailureOutcome {
  if (message.includes('Nothing on the cluster was changed')) {
    return 'unchanged';
  }
  if (message.startsWith('the control plane provider refused to rebuild')) {
    return 'refused';
  }
  if (message.startsWith('the rebuild of the control plane failed') || message.startsWith('the control plane provider did not')) {
    return 'rebuildFailed';
  }
  if (message.startsWith('the control plane was rebuilt from')) {
    return 'rebuiltIncomplete';
  }
  if (message.includes('The cluster runs with the data from before')) {
    return 'dataFromBefore';
  }
  if (message.startsWith('etcd was restored from')) {
    return 'restoredIncomplete';
  }

  return 'unknown';
}

export interface RestoreServer {
  name: string;
  role: string;
  /** What the node reported, as the backend wrote it; '' while it has not reported */
  result: string;
  state: 'ok' | 'failed' | 'waiting';
}

export interface RestoreStep {
  phase: string;
  state: 'done' | 'active' | 'waiting';
}

export interface RestoreView {
  name: string;
  snapshot: string;
  /** local or s3: as the backend resolved it, else as requested */
  source: string;
  /** The backend's phase, unchanged; '' while the controller has not written any status */
  phase: string;
  state: RestoreState;
  /** The backend's message, unchanged */
  message: string;
  /** Only for a failed restore */
  outcome: FailureOutcome;
  servers: RestoreServer[];
  /** Agent nodes whose rke2-agent is restarted */
  agents: string[];
  requested: string;
  /** When the servers were told to stop, or the rebuild was asked for: from then on the cluster is being changed. '' before that */
  started: string;
  completed: string;
  steps: RestoreStep[];
  /** The request states that the control plane is lost */
  lost: boolean;
  /** The restore rebuilds the control plane (the API of the cluster did not answer); false for a restore in place */
  rebuilding: boolean;
  /** What the control plane provider reported last about the rebuild, unchanged; null when it has not been asked */
  rebuild: { phase: string; message: string; machine: string } | null;
}

function view(obj: any): RestoreView {
  const st = obj?.status || {};
  const phase = `${ st.phase || '' }`;
  const message = `${ st.message || '' }`;
  const state: RestoreState = phase === 'Succeeded' ? 'succeeded' : (phase === 'Failed' ? 'failed' : (phase ? 'running' : 'requested'));
  const servers = Array.isArray(st.servers) ? st.servers : [];
  const rebuild = st.rebuild && typeof st.rebuild === 'object' ? {
    phase: `${ st.rebuild.phase || '' }`, message: `${ st.rebuild.message || '' }`, machine: `${ st.rebuild.machine || '' }`
  } : null;
  const lost = obj?.spec?.controlPlaneLost === true;
  // The backend decides which of the two it is: it rebuilds only when the API does not answer. Until it has
  // decided (Validating, no server armed) a request that states the loss is shown as a rebuild.
  // A request that ended before a server was armed because the API did not answer was on its way to a rebuild too.
  const rebuilding = phase === 'Rebuilding' || !!rebuild || st.rebuilt === true || !!st.controlPlane ||
    (!servers.length && (!!st.apiDownSince || (lost && ['', 'Validating'].includes(phase))));
  const phases = rebuilding ? REBUILD_PHASES : RESTORE_PHASES;
  const at = phases.indexOf(phase);
  // A phase this page does not know (a later backend) is shown as it is, as the step that runs
  const steps: RestoreStep[] = FINAL.includes(phase) ? [] : [
    ...phases.map((p, i): RestoreStep => ({ phase: p, state: at < 0 ? 'waiting' : (i < at ? 'done' : (i === at ? 'active' : 'waiting')) })),
    ...(phase && at < 0 ? [{ phase, state: 'active' } as RestoreStep] : []),
  ];

  return {
    name:     `${ obj?.metadata?.name || '' }`,
    snapshot: `${ obj?.spec?.snapshotName || '' }`,
    source:   `${ st.source || obj?.spec?.source || '' }`,
    phase,
    state,
    message,
    outcome:  state === 'failed' ? failureOutcome(message) : '',
    servers:  servers.map((s: any): RestoreServer => {
      const result = `${ s?.result || '' }`;

      return {
        name: `${ s?.name || '' }`, role: `${ s?.role || '' }`, result, state: !result ? 'waiting' : (result === 'ok' ? 'ok' : 'failed')
      };
    }),
    agents:    (Array.isArray(st.agents) ? st.agents : []).map((a: any) => `${ a }`),
    requested: `${ obj?.metadata?.creationTimestamp || '' }`,
    started:   `${ st.startedAt || '' }`,
    completed: `${ st.completedAt || '' }`,
    steps,
    lost,
    rebuilding,
    rebuild,
  };
}

/** The restores of one cluster, newest first. `items`: the EtcdRestore objects of the cluster's namespace. */
export function restoreViews(items: any[] | null | undefined, clusterName: string): RestoreView[] {
  return (items || []).filter((o) => o?.spec?.clusterName === clusterName).map(view)
    .sort((a, b) => b.requested.localeCompare(a.requested) || b.name.localeCompare(a.name));
}

/** The restore that is not final yet; undefined when none runs */
export function runningRestore(views: RestoreView[]): RestoreView | undefined {
  return views.find((v) => v.state === 'requested' || v.state === 'running');
}

/** True when a request has had no status for longer than a working controller needs to write one */
export function notPickedUp(v: RestoreView | undefined, now: number = Date.now()): boolean {
  if (!v || v.state !== 'requested') {
    return false;
  }
  const t = Date.parse(v.requested);

  return !Number.isNaN(t) && now - t > PICKUP_SECONDS * 1000;
}

/** Whole seconds between two timestamps; null when one is missing or unreadable */
export function secondsBetween(from: string, to: string): number | null {
  const a = Date.parse(from);
  const b = Date.parse(to);

  return Number.isNaN(a) || Number.isNaN(b) ? null : Math.max(0, Math.round((b - a) / 1000));
}

/** "7 min 22 s" */
export function durationText(seconds: number | null): string {
  if (seconds === null) {
    return '';
  }

  return seconds >= 60 ? `${ Math.floor(seconds / 60) } min ${ seconds % 60 } s` : `${ seconds } s`;
}

// ---- What the page checks before it offers a restore ----

const CONTROL_PLANE_LABEL = 'cluster.x-k8s.io/control-plane';

function conditionStatus(obj: any, type: string): string {
  return `${ (obj?.status?.conditions || []).find((c: any) => c?.type === type)?.status || '' }`;
}

export interface ControlPlaneHealth {
  total: number;
  /** Control plane machines that run and whose node Cluster API reports healthy */
  healthy: number;
  /** The control plane was initialized once: a cluster that is still being created is not "lost" */
  initialized: boolean;
  /** Initialized, and no machine of the control plane is healthy: this restore cannot be used */
  lost: boolean;
}

/** Health of the control plane machines as Cluster API reports it on the management cluster. null: machines not readable */
export function controlPlaneHealth(machines: any[] | null | undefined, controlPlane: any): ControlPlaneHealth | null {
  if (!machines) {
    return null;
  }
  const cps = machines.filter((m) => CONTROL_PLANE_LABEL in (m?.metadata?.labels || {}));
  const healthy = cps.filter((m) => m?.status?.phase === 'Running' && !m?.metadata?.deletionTimestamp && conditionStatus(m, 'NodeHealthy') === 'True').length;
  const initialized = controlPlane?.status?.initialization?.controlPlaneInitialized === true || controlPlane?.status?.initialized === true || conditionStatus(controlPlane, 'Initialized') === 'True';

  return {
    total: cps.length, healthy, initialized, lost: initialized && healthy === 0
  };
}

/**
 * A rollout is under way: machines are being created, replaced or deleted. Read from the pool objects and
 * the machines on the management cluster: a pool that does not have all its replicas ready and up to date,
 * a machine that is not Running, or one that is being deleted. '' when none; else which object says so.
 */
export function rolloutRunning(controlPlane: any, machineDeployments: any[] | null | undefined, machines: any[] | null | undefined): string {
  const pools = [controlPlane, ...(machineDeployments || [])].filter((p) => !!p);

  for (const p of pools) {
    const want = Number(p.spec?.replicas ?? 0);
    const st = p.status || {};
    const upToDate = st.upToDateReplicas ?? st.updatedReplicas;

    if (Number(st.replicas ?? 0) !== want || Number(st.readyReplicas ?? 0) !== want || (upToDate !== undefined && Number(upToDate) !== want)) {
      return `${ p.kind || 'pool' } ${ p.metadata?.name || '' }`.trim();
    }
  }
  const moving = (machines || []).find((m) => m?.status?.phase !== 'Running' || !!m?.metadata?.deletionTimestamp);

  return moving ? `Machine ${ moving.metadata?.name || '' }`.trim() : '';
}

/**
 * When the cluster last changed its release: the creation of its Release object (the first upgrade), or a
 * later change of the OS or Kubernetes phase that was a real upgrade. '' for a cluster that was never upgraded.
 * A change of chart values rewrites those two conditions with the reason VersionApplied; an upgrade that such
 * a change followed is then no longer visible here.
 */
export function lastUpgradeTime(release: any): string {
  if (!release) {
    return '';
  }
  const times = [`${ release.metadata?.creationTimestamp || '' }`];

  (release.status?.conditions || []).forEach((c: any) => {
    if (['OSUpgraded', 'KubernetesUpgraded'].includes(c?.type) && c?.reason !== 'VersionApplied' && c?.lastTransitionTime) {
      times.push(`${ c.lastTransitionTime }`);
    }
  });

  return times.filter((t) => !!t).sort().pop() || '';
}

export interface RestoreFacts {
  /** undefined: not read yet. The EtcdRestore API on the management cluster: served, absent (404), or refused (403) */
  api: 'served' | 'absent' | 'denied' | undefined;
  /** May the user create restore objects in the cluster's namespace; null: the question could not be asked */
  canCreate: boolean | null | undefined;
  restoreRunning: boolean;
  /** Rancher reaches the cluster's API */
  reachable: boolean;
  health: ControlPlaneHealth | null;
  /** Server nodes (etcd role) of the workload cluster that are not Ready, by name; null: nodes not readable */
  serversNotReady: string[] | null;
  /** The Cluster is paused, and not by a restore */
  paused: boolean;
  /** An upgrade runs or waits (the Release of the cluster) */
  upgradeRunning: boolean;
  /** That upgrade is a change of chart values only */
  configuring: boolean;
  /** '' or the object that shows a rollout */
  rollout: string;
  /** A snapshot is being taken or deleted by a Job of this page */
  snapshotJobRunning: boolean;
}

/**
 * Why no restore can be started now, '' when one can. The first reason that applies:
 * the backend is not there, the user may not use it, one is running, the cluster cannot take one.
 */
export type RestoreBlock = '' | 'unknown' | 'noController' | 'noRight' | 'restoreRunning' | 'controlPlaneLost' | 'notReachable'
  | 'serversNotReady' | 'paused' | 'upgradeRunning' | 'configuring' | 'rollout' | 'snapshotJob';

export function restoreBlock(f: RestoreFacts): RestoreBlock {
  if (f.api === 'absent') {
    return 'noController';
  }
  if (f.api === 'denied' || f.canCreate === false) {
    return 'noRight';
  }
  if (f.api === undefined || f.canCreate === undefined || f.canCreate === null) {
    return 'unknown';
  }
  if (f.restoreRunning) {
    return 'restoreRunning';
  }
  if (f.health?.lost) {
    return 'controlPlaneLost';
  }
  if (!f.reachable || f.serversNotReady === null) {
    return 'notReachable';
  }
  if (f.serversNotReady.length) {
    return 'serversNotReady';
  }
  if (f.paused) {
    return 'paused';
  }
  if (f.upgradeRunning) {
    return f.configuring ? 'configuring' : 'upgradeRunning';
  }
  if (f.rollout) {
    return 'rollout';
  }

  return f.snapshotJobRunning ? 'snapshotJob' : '';
}

/** The control is not shown at all for these reasons (a banner says why); for the others it is shown disabled */
export function restoreHidden(block: RestoreBlock): boolean {
  return ['unknown', 'noController', 'noRight'].includes(block);
}

/** Server nodes (etcd role) that are not Ready; null when the nodes could not be read */
export function serversNotReady(nodes: any[] | null | undefined): string[] | null {
  if (!nodes) {
    return null;
  }

  return nodes.filter((n) => {
    const labels = n?.metadata?.labels || {};

    return ('node-role.kubernetes.io/etcd' in labels || 'node-role.kubernetes.io/control-plane' in labels) &&
      !(n?.status?.conditions || []).some((c: any) => c?.type === 'Ready' && c?.status === 'True');
  }).map((n) => `${ n?.metadata?.name || '' }`);
}

/**
 * Why one row of the snapshot list cannot be restored, '' when it can:
 * - badName: the name cannot be passed on safely
 * - notReady: RKE2 does not report the snapshot as usable
 * - nodeGone: the row is a file on a node that is no longer part of the cluster
 * - beforeUpgrade: the snapshot is older than the cluster's last upgrade. Its data names the release from
 *   before, while the nodes keep the release they run: not tested, so not offered.
 */
export type RowBlock = '' | 'badName' | 'notReady' | 'nodeGone' | 'beforeUpgrade';

export function rowBlock(row: SnapshotRow, nodeNames: string[] | null, upgradedAt: string): RowBlock {
  if (!validSnapshotName(row.name)) {
    return 'badName';
  }
  if (!row.ready || !!row.error) {
    return 'notReady';
  }
  if (!row.s3 && nodeNames && !nodeNames.includes(row.node)) {
    return 'nodeGone';
  }
  const taken = Date.parse(row.created);
  const upgraded = Date.parse(upgradedAt);

  return !Number.isNaN(taken) && !Number.isNaN(upgraded) && taken < upgraded ? 'beforeUpgrade' : '';
}

/** The confirmation is given by typing the cluster's name, exactly */
export function confirmed(typed: string, clusterName: string): boolean {
  return !!clusterName && typed.trim() === clusterName;
}

// ---- Restore after the loss of every control plane machine ----

/**
 * The list of snapshots is read from the cluster itself (RKE2's ETCDSnapshotFile objects), so it is gone with
 * the control plane. While the cluster answers, this page therefore keeps a copy of the rows that are objects
 * in the S3 bucket on the management cluster: one annotation on the Cluster object, written with the user's
 * own rights. No S3 credential is involved: the copy holds names, times and sizes, as the cluster listed them.
 *
 * What the copy cannot show: a snapshot taken after this page last read the list with a user who may write
 * the annotation (so, with a schedule, usually the newest ones), and whether an object it names is still in
 * the bucket (retention deletes them). The backend checks the bucket before it changes anything.
 */
export const SNAPSHOT_RECORD_ANNOTATION = 'elemental.suse.com/s3-snapshots';
/** Rows kept, newest first: an annotation is not a database */
export const SNAPSHOT_RECORD_MAX = 30;

export interface SnapshotRecord {
  /** When the page read the list it copied */
  at: string;
  /** Release the Lifecycle Manager had applied then (an upgrade in place); '' when it had applied none */
  release: string;
  rows: SnapshotRow[];
}

/** The rows worth keeping: usable objects in the bucket with a plain name, newest first, one per name */
function recordRows(rows: SnapshotRow[]): { n: string; c: string; s: number; l: string }[] {
  const seen: Record<string, boolean> = {};

  return [...rows].filter((r) => r.s3 && r.ready && !r.error && validSnapshotName(r.name))
    .sort((a, b) => b.created.localeCompare(a.created) || a.name.localeCompare(b.name))
    .filter((r) => (seen[r.name] ? false : (seen[r.name] = true)))
    .slice(0, SNAPSHOT_RECORD_MAX)
    .map((r) => ({
      n: r.name, c: r.created, s: r.size, l: r.location
    }));
}

/** The annotation value for a list as read at `at`; the content does not depend on the order of `rows` */
export function snapshotRecordValue(rows: SnapshotRow[], release: string, at: string): string {
  return JSON.stringify({
    at, release, snapshots: recordRows(rows)
  });
}

/** The copy kept on the Cluster object; null when there is none or it cannot be read */
export function parseSnapshotRecord(cluster: any): SnapshotRecord | null {
  const raw = cluster?.metadata?.annotations?.[SNAPSHOT_RECORD_ANNOTATION];

  if (!raw) {
    return null;
  }
  try {
    const d = JSON.parse(raw);

    if (!d || !Array.isArray(d.snapshots)) {
      return null;
    }

    return {
      at:      `${ d.at || '' }`,
      release: `${ d.release || '' }`,
      rows:    d.snapshots.filter((x: any) => validSnapshotName(`${ x?.n || '' }`)).map((x: any): SnapshotRow => ({
        name: `${ x.n }`, node: '', location: `${ x.l || '' }`, s3: true, size: Number(x.s) || 0, created: `${ x.c || '' }`, ready: true, error: ''
      })),
    };
  } catch (e) {
    return null;
  }
}

/**
 * Whether the copy has to be written again: the rows or the release differ from what is kept. The time alone
 * is no reason (the page would write every minute). An empty list does not replace a kept one: right after a
 * restore or a rollout RKE2 lists the bucket again and the list is empty for a moment.
 */
export function snapshotRecordStale(cluster: any, rows: SnapshotRow[], release: string): boolean {
  const kept = parseSnapshotRecord(cluster);
  const now = recordRows(rows);

  if (!kept) {
    return now.length > 0;
  }
  if (!now.length) {
    return false;
  }

  return kept.release !== release || JSON.stringify(now.map((r) => [r.n, r.c])) !== JSON.stringify(kept.rows.map((r) => [r.name, r.created]));
}

export interface LostFacts {
  api: 'served' | 'absent' | 'denied' | undefined;
  canCreate: boolean | null | undefined;
  restoreRunning: boolean;
  health: ControlPlaneHealth | null;
  /** Rancher reaches the cluster's API */
  reachable: boolean;
  /** The control plane object names an S3 target for snapshots */
  s3Target: boolean;
  /** The Cluster is being deleted */
  deleting: boolean;
}

/**
 * Why a rebuild of the control plane from the bucket is not offered, '' when it is. It is offered only when
 * Cluster API reports NO control plane machine healthy on a cluster that was initialized, AND Rancher does not
 * reach the API. `notLost` is the guard: one healthy control plane machine and the path does not exist.
 */
export type LostBlock = '' | 'unknown' | 'noController' | 'noRight' | 'restoreRunning' | 'notLost' | 'stillReachable' | 'noS3Target' | 'deleting';

export function lostBlock(f: LostFacts): LostBlock {
  if (!f.health || !f.health.lost) {
    return 'notLost';
  }
  if (f.api === 'absent') {
    return 'noController';
  }
  if (f.api === 'denied' || f.canCreate === false) {
    return 'noRight';
  }
  if (f.api === undefined || f.canCreate === undefined || f.canCreate === null) {
    return 'unknown';
  }
  if (f.deleting) {
    return 'deleting';
  }
  if (f.restoreRunning) {
    return 'restoreRunning';
  }
  if (f.reachable) {
    return 'stillReachable';
  }

  return f.s3Target ? '' : 'noS3Target';
}
