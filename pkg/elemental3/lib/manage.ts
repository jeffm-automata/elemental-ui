/**
 * Manage journeys on a running cluster: automatic replacement of failed worker machines, node labels of a
 * worker pool, certificate rotation by replacing the machines, etcd snapshots.
 *
 * As everywhere in this package the page only writes objects a user could apply with kubectl; the work is
 * done by Cluster API, the RKE2 provider and RKE2 itself. No dependencies.
 */
import {
  API, ApiRef, CREATED_BY_LABEL, CREATED_BY_VALUE, DEPLOYMENT_NAME_LABEL
} from './objects';

export {
  MHC_API, DEFAULT_UNHEALTHY_MINUTES, NODE_STARTUP_SECONDS, healthCheck, healthCheckName
} from './objects';

// ---- Replace a control plane machine by hand (J-MANAGE-02: "control-plane node replacement keeps etcd quorum") ----

export interface ReplaceGuard {
  allowed: boolean;
  /** Why not: a key under elemental3.machines.cpReplace.blocked; '' when allowed */
  reason: '' | 'tooFew' | 'othersNotHealthy' | 'rolloutRunning' | 'deleting' | 'notFound';
  params: Record<string, any>;
}

const CP_LABEL = 'cluster.x-k8s.io/control-plane';

function machineHealthy(m: any): boolean {
  const nodeHealthy = (m?.status?.conditions || []).concat(m?.status?.v1beta2?.conditions || []).find((c: any) => c.type === 'NodeHealthy');

  return m?.status?.phase === 'Running' && !m?.metadata?.deletionTimestamp && (!nodeHealthy || nodeHealthy.status === 'True');
}

/**
 * May this control plane machine be replaced now? Replacing it is one DELETE of the Machine: the RKE2 control
 * plane provider moves etcd leadership away, removes the machine's etcd member before the VM goes, and creates
 * a new machine because the RKE2ControlPlane still wants the same count. While the machine is gone etcd has
 * one member less, so the replace is offered only when losing one more member would still not be the end:
 *  - the control plane has three machines or more (with one or two, the delete takes the API away);
 *  - every OTHER control plane machine is Running with a healthy node, and none is being deleted;
 *  - the control plane is not in a rollout (wanted, existing, ready and up-to-date counts are equal).
 * The machine itself may be unhealthy: that is the case a replace is for.
 */
export function controlPlaneReplaceGuard(machines: any[] | null | undefined, controlPlane: any, name: string): ReplaceGuard {
  const cps = (machines || []).filter((m) => CP_LABEL in (m?.metadata?.labels || {}));
  const mine = cps.find((m) => m?.metadata?.name === name);
  const no = (reason: ReplaceGuard['reason'], params: Record<string, any> = {}): ReplaceGuard => ({
    allowed: false, reason, params
  });

  if (!mine) {
    return no('notFound');
  }
  if (mine.metadata?.deletionTimestamp) {
    return no('deleting');
  }
  if (cps.length < 3) {
    return no('tooFew', { count: cps.length });
  }
  const others = cps.filter((m) => m !== mine);
  const bad = others.filter((m) => !machineHealthy(m)).map((m) => m.metadata?.name || '');

  if (bad.length) {
    return no('othersNotHealthy', { machines: bad.join(', ') });
  }
  const want = Number(controlPlane?.spec?.replicas ?? cps.length);
  const st = controlPlane?.status || {};
  const upToDate = st.upToDateReplicas ?? st.updatedReplicas;

  // The machine to replace may be the one that is not ready: the others must make up the rest.
  if (cps.length !== want || Number(st.replicas ?? want) !== want || (upToDate !== undefined && Number(upToDate) !== want)) {
    return no('rolloutRunning', { want, have: cps.length });
  }

  return {
    allowed: true, reason: '', params: { others: others.length }
  };
}

// ---- Automatic replacement of a failed worker (J-MANAGE-02, the automatic half) ----

export const MAX_UNHEALTHY_MINUTES = 24 * 60;

export function validMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_UNHEALTHY_MINUTES;
}

const TOPOLOGY_OWNED_LABEL = 'topology.cluster.x-k8s.io/owned';

/** The health check that selects the machines of a pool, whoever wrote it; undefined when there is none. */
export function healthCheckFor(checks: any[] | null | undefined, clusterName: string, poolName: string): any {
  return (checks || []).find((c) => c?.spec?.clusterName === clusterName && (
    c?.spec?.selector?.matchLabels?.[DEPLOYMENT_NAME_LABEL] === poolName ||
    // The check Cluster API's topology controller makes for a pool of a cluster made from a ClusterClass: it is
    // named after the pool's MachineDeployment and selects by the controller's own labels
    (c?.metadata?.labels?.[TOPOLOGY_OWNED_LABEL] !== undefined && c?.metadata?.name === poolName)
  ));
}

export interface HealthCheckSummary {
  name: string;
  /** Minutes until a not ready node is replaced; 0 when the object states no node condition */
  minutes: number;
  /** Machines the check watches and how many of them it finds healthy; undefined until the controller reports */
  expected?: number;
  healthy?: number;
  /** False while the check is not allowed to remediate (its limit is exceeded, or it is paused) */
  remediating: boolean;
}

export function healthCheckSummary(check: any): HealthCheckSummary | null {
  if (!check) {
    return null;
  }
  const seconds = (check.spec?.checks?.unhealthyNodeConditions || []).map((c: any) => Number(c.timeoutSeconds)).filter((s: number) => s > 0);
  const allowed = (check.status?.conditions || []).find((c: any) => c.type === 'RemediationAllowed');

  return {
    name:        check.metadata?.name || '',
    minutes:     seconds.length ? Math.round(Math.min(...seconds) / 60) : 0,
    expected:    check.status?.expectedMachines,
    healthy:     check.status?.currentHealthy,
    remediating: !allowed || allowed.status !== 'False',
  };
}

// ---- Node labels of a worker pool (J-MANAGE-08, the node label part) ----

const LABEL_NAME = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const LABEL_PREFIX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

export interface ParsedLabels {
  /** `key=value`, in the order typed, a repeated key keeps its last value */
  labels: string[];
  /** Entries that are not valid, each with the reason code `syntax`, `key`, `value` or `reserved` */
  errors: { entry: string; code: string }[];
}

/**
 * Labels as typed: `key=value` separated by commas, blanks or line ends. A key in the `kubernetes.io` or
 * `k8s.io` name spaces is refused: the kubelet refuses to start with most of them, and a machine that
 * cannot start its kubelet never becomes a node.
 */
export function parseLabels(text: string): ParsedLabels {
  const out: ParsedLabels = { labels: [], errors: [] };
  const seen: { [key: string]: number } = {};

  `${ text || '' }`.split(/[\s,]+/).filter((e) => !!e).forEach((entry) => {
    const eq = entry.indexOf('=');

    if (eq < 1) {
      out.errors.push({ entry, code: 'syntax' });

      return;
    }
    const key = entry.slice(0, eq);
    const value = entry.slice(eq + 1);
    const slash = key.lastIndexOf('/');
    const prefix = slash >= 0 ? key.slice(0, slash) : '';
    const name = slash >= 0 ? key.slice(slash + 1) : key;

    if (!LABEL_NAME.test(name) || (slash >= 0 && (!LABEL_PREFIX.test(prefix) || prefix.length > 253))) {
      out.errors.push({ entry, code: 'key' });
    } else if (/(^|\.)(kubernetes|k8s)\.io$/.test(prefix)) {
      out.errors.push({ entry, code: 'reserved' });
    } else if (value !== '' && !LABEL_NAME.test(value)) {
      out.errors.push({ entry, code: 'value' });
    } else if (key in seen) {
      out.labels[seen[key]] = entry;
    } else {
      seen[key] = out.labels.length;
      out.labels.push(entry);
    }
  });

  return out;
}

/** Node labels a bootstrap template gives every machine made from it (`agentConfig.nodeLabels`). */
export function poolLabels(bootstrapTemplate: any): string[] {
  const l = bootstrapTemplate?.spec?.template?.spec?.agentConfig?.nodeLabels;

  return Array.isArray(l) ? l.map((x: any) => `${ x }`) : [];
}

export function sameLabels(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

/**
 * Bootstrap templates are immutable for Cluster API, as machine templates are: a pool gets other node
 * labels by pointing it at a new template, which rolls its machines. Returns the new template: the
 * current one with the labels replaced, under a new name, without anything the server owns.
 */
export function relabelledBootstrapTemplate(current: any, poolName: string, labels: string[], stamp: string): any {
  const suffix = `-labels-${ stamp }`;
  const spec = JSON.parse(JSON.stringify(current?.spec || {}));

  spec.template = spec.template || {};
  if (spec.template.metadata && !Object.keys(spec.template.metadata).length) {
    delete spec.template.metadata;
  }
  spec.template.spec = spec.template.spec || {};
  const agentConfig = { ...(spec.template.spec.agentConfig || {}) };

  if (labels.length) {
    agentConfig.nodeLabels = [...labels];
  } else {
    delete agentConfig.nodeLabels;
  }
  spec.template.spec.agentConfig = agentConfig;

  return {
    apiVersion: current?.apiVersion || `${ API.bootstrap.group }/${ API.bootstrap.version }`,
    kind:       API.bootstrap.kind,
    metadata:   {
      name:      `${ poolName.slice(0, 63 - suffix.length) }${ suffix }`,
      namespace: current?.metadata?.namespace,
      labels:    current?.metadata?.labels || {},
    },
    spec,
  };
}

export function poolBootstrapPatch(templateName: string): any {
  return { spec: { template: { spec: { bootstrap: { configRef: { name: templateName } } } } } };
}

// ---- Certificate rotation by replacing the machines (J-MANAGE-05) ----

/** Node annotation that records the request on control plane nodes; changing it is what rolls them */
export const ROTATED_ANNOTATION = 'elemental.suse.com/certificates-rotated';

export type RotateScope = 'all' | 'controlPlane' | 'workers';

export interface RotatePatch {
  api: ApiRef;
  name: string;
  patch: any;
}

/** RFC 3339 without fractions of a second, as Cluster API's `rollout.after` is written */
export function rotationStamp(now: Date = new Date()): string {
  return now.toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * Every RKE2 node gets its certificates from the cluster's certificate authorities when it joins, valid
 * from that day. Replacing the machines therefore rotates every service certificate, one machine at a
 * time and with a drain, and needs nothing on the nodes.
 * Workers: `spec.rollout.after` of the MachineDeployment, Cluster API's own field for "replace all
 * machines created before". The RKE2ControlPlane has no such field: it replaces its machines when their
 * bootstrap configuration changes, so the request is recorded as a node annotation in `agentConfig`.
 * The control plane first in the list: its patch is the one that can be refused.
 */
export function rotatePatches(scope: RotateScope, controlPlaneName: string, poolNames: string[], stamp: string): RotatePatch[] {
  const out: RotatePatch[] = [];

  if (scope !== 'workers' && controlPlaneName) {
    out.push({
      api: API.controlPlane, name: controlPlaneName, patch: { spec: { agentConfig: { nodeAnnotations: { [ROTATED_ANNOTATION]: stamp } } } }
    });
  }
  if (scope !== 'controlPlane') {
    poolNames.forEach((name) => out.push({
      api: API.md, name, patch: { spec: { rollout: { after: stamp } } }
    }));
  }

  return out;
}

/** RKE2 signs node certificates for this many days */
export const CERTIFICATE_DAYS = 365;

export interface CertificateAge {
  /** Node that joined first, when it joined, and when certificates issued that day run out */
  node: string;
  issued: string;
  expires: string;
}

/**
 * The oldest certificates of the cluster, estimated from the nodes: a node's certificates are issued when
 * it joins. RKE2 renews them by itself at a restart in the last months before they run out, so the real
 * date can be later, never earlier. null when no node states when it was created.
 */
export function oldestCertificates(nodes: any[] | null | undefined): CertificateAge | null {
  const joined = (nodes || []).map((n) => ({ node: `${ n?.metadata?.name || '' }`, at: Date.parse(n?.metadata?.creationTimestamp || '') })).filter((n) => !Number.isNaN(n.at)).sort((a, b) => a.at - b.at);

  if (!joined.length) {
    return null;
  }
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  return {
    node: joined[0].node, issued: day(joined[0].at), expires: day(joined[0].at + CERTIFICATE_DAYS * 24 * 3600 * 1000)
  };
}

export interface Rotation {
  /** When the last rotation was requested, '' when never */
  controlPlane: string;
  workers: string;
}

export function lastRotation(controlPlane: any, machineDeployments: any[] | null | undefined): Rotation {
  const workers = (machineDeployments || []).map((md) => `${ md?.spec?.rollout?.after || '' }`).filter((x) => !!x).sort();

  return {
    controlPlane: `${ controlPlane?.spec?.agentConfig?.nodeAnnotations?.[ROTATED_ANNOTATION] || '' }`,
    workers:      workers.length ? workers[workers.length - 1] : '',
  };
}

export interface RotationProgress {
  /** Machines of the scope created after the request and running */
  replaced: number;
  /** Machines the scope wants */
  wanted: number;
  /** Machines created before the request that still exist */
  old: number;
  done: boolean;
}

/**
 * How far a requested rotation is, from the machines alone: a machine created after the request has new
 * certificates. `machines` are rows with role, phase and creation time.
 */
export function rotationProgress(requested: string, machines: { role: string; phase: string; created: string }[], role: 'controlPlane' | 'worker', wanted: number): RotationProgress | null {
  const at = Date.parse(requested);

  if (!requested || Number.isNaN(at)) {
    return null;
  }
  const mine = machines.filter((m) => m.role === role);
  // Creation times have whole seconds, and so has the request: a machine created in the same second is new
  const isNew = (m: { created: string }) => Date.parse(m.created) >= at;
  const replaced = mine.filter((m) => isNew(m) && m.phase === 'Running').length;
  const old = mine.filter((m) => !isNew(m)).length;

  return {
    replaced, wanted, old, done: old === 0 && replaced >= wanted
  };
}

// ---- etcd snapshots (J-MANAGE-03) ----

/** RKE2 records every snapshot it knows as an object of this kind in the workload cluster */
export const SNAPSHOT_FILES_PATH = '/apis/k3s.cattle.io/v1/etcdsnapshotfiles';

/** What RKE2 does when nothing is configured: a snapshot every twelve hours on every server, five kept */
export const DEFAULT_SNAPSHOT_CRON = '0 */12 * * *';
export const DEFAULT_SNAPSHOT_RETENTION = 5;

export interface SnapshotRow {
  name: string;
  node: string;
  /** `file://…` on the node, or `s3://…` */
  location: string;
  s3: boolean;
  /** Bytes; 0 when not reported */
  size: number;
  created: string;
  ready: boolean;
  error: string;
}

export function snapshotRows(items: any[] | null | undefined): SnapshotRow[] {
  return (items || []).map((s) => {
    const location = `${ s?.spec?.location || s?.status?.location || '' }`;

    return {
      name:    `${ s?.spec?.snapshotName || s?.metadata?.name || '' }`,
      node:    `${ s?.spec?.nodeName || '' }`,
      location,
      s3:      !!s?.spec?.s3 || location.startsWith('s3://'),
      size:    Number(s?.status?.size) || 0,
      created: `${ s?.status?.creationTime || s?.metadata?.creationTimestamp || '' }`,
      ready:   s?.status?.readyToUse === true,
      error:   `${ s?.status?.error?.message || '' }`,
    };
  }).sort((a, b) => b.created.localeCompare(a.created) || a.name.localeCompare(b.name));
}

export function sizeText(bytes: number): string {
  if (!bytes) {
    return '';
  }

  return bytes >= 1024 * 1024 ? `${ (bytes / 1024 / 1024).toFixed(1) } MiB` : `${ Math.ceil(bytes / 1024) } KiB`;
}

export interface SnapshotSchedule {
  /** false: automatic snapshots are switched off */
  enabled: boolean;
  cron: string;
  retention: number;
  /** True when the control plane object states the value; false when it is RKE2's default */
  stated: boolean;
  /** S3 target as configured (endpoint/bucket), '' when snapshots stay on the nodes */
  s3: string;
  s3Config: S3Target | null;
  /** Name of the Secret with the CA certificate the endpoint's certificate is verified against, '' when none */
  s3CaSecret: string;
}

export interface S3Target {
  /** Host and optional port, without a scheme */
  endpoint: string;
  bucket: string;
  folder: string;
  region: string;
  /** Do not verify the endpoint's certificate */
  skipTlsVerify: boolean;
}

/** The schedule as the RKE2ControlPlane states it, with RKE2's defaults where it states nothing. */
export function snapshotSchedule(controlPlane: any): SnapshotSchedule {
  const b = controlPlane?.spec?.serverConfig?.etcd?.backupConfig || {};
  const retention = Number(b.retention);

  return {
    enabled:   b.disableAutomaticSnapshots !== true,
    cron:      `${ b.scheduleCron || DEFAULT_SNAPSHOT_CRON }`,
    retention: Number.isInteger(retention) && retention > 0 ? retention : DEFAULT_SNAPSHOT_RETENTION,
    stated:    !!b.scheduleCron || !!b.retention || b.disableAutomaticSnapshots === true,
    s3:        b.s3?.endpoint ? `${ b.s3.endpoint }/${ b.s3.bucket || '' }` : '',
    s3Config:  b.s3?.endpoint ? {
      endpoint: `${ b.s3.endpoint }`, bucket: `${ b.s3.bucket || '' }`, folder: `${ b.s3.folder || '' }`, region: `${ b.s3.region || '' }`, skipTlsVerify: b.s3.enforceSslVerify !== true
    } : null,
    s3CaSecret: b.s3?.endpoint ? `${ b.s3.endpointCAsecret?.name || '' }` : '',
  };
}

const CRON_FIELD = /^(\*|\d+(-\d+)?)(\/\d+)?(,(\*|\d+(-\d+)?)(\/\d+)?)*$/;

/** Five fields of numbers, ranges, lists and steps: what RKE2's scheduler takes, without month and day names. */
export function validCron(text: string): boolean {
  const fields = `${ text || '' }`.trim().split(/\s+/);

  return fields.length === 5 && fields.every((f) => CRON_FIELD.test(f));
}

export function validRetention(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 1000;
}

const S3_ENDPOINT = /^[A-Za-z0-9]([-A-Za-z0-9.]*[A-Za-z0-9])?(:\d{1,5})?$/;
const S3_BUCKET = /^[a-z0-9][-a-z0-9.]{1,61}[a-z0-9]$/;

/** Field names of an S3 target that are not usable: `endpoint` (host or host:port, no scheme) and `bucket`. */
export function invalidS3(t: S3Target): string[] {
  const out: string[] = [];

  if (!S3_ENDPOINT.test(t.endpoint.trim())) {
    out.push('endpoint');
  }
  if (!S3_BUCKET.test(t.bucket.trim())) {
    out.push('bucket');
  }

  return out;
}

export function sameS3(a: S3Target | null, b: S3Target | null): boolean {
  return (!a && !b) || (!!a && !!b && a.endpoint.trim() === b.endpoint.trim() && a.bucket.trim() === b.bucket.trim() && a.folder.trim() === b.folder.trim() && a.region.trim() === b.region.trim() && a.skipTlsVerify === b.skipTlsVerify);
}

/**
 * The Secret the RKE2 provider reads the S3 keys from (`aws_access_key_id`, `aws_secret_access_key`),
 * owned by the Cluster so that it goes with it. A new name every time: the page cannot read or change
 * a Secret it wrote earlier, only write another one.
 */
export function s3Secret(clusterName: string, namespace: string, clusterUid: string, accessKey: string, secretKey: string, stamp: string): any {
  const suffix = `-etcd-s3-${ stamp }`;
  const metadata: any = {
    name:   `${ clusterName.slice(0, 63 - suffix.length) }${ suffix }`,
    namespace,
    labels: { 'cluster.x-k8s.io/cluster-name': clusterName, [CREATED_BY_LABEL]: CREATED_BY_VALUE },
  };

  if (clusterUid) {
    metadata.ownerReferences = [{
      apiVersion: `${ API.cluster.group }/${ API.cluster.version }`, kind: API.cluster.kind, name: clusterName, uid: clusterUid
    }];
  }

  return {
    apiVersion: 'v1', kind: 'Secret', metadata, type: 'Opaque', stringData: { aws_access_key_id: accessKey, aws_secret_access_key: secretKey }
  };
}

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----\s+([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g;

/**
 * Number of certificates in a PEM text; 0 when the text is not usable as a CA bundle: something else than
 * certificates in it (a key, for instance), or a certificate body that is not base64.
 */
export function pemCertificates(text: string): number {
  const t = `${ text || '' }`.trim();
  const blocks = t.match(PEM_CERTIFICATE) || [];
  const rest = t.replace(PEM_CERTIFICATE, '').trim();

  if (!blocks.length || rest) {
    return 0;
  }
  const bodies = blocks.map((b) => b.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, ''));

  return bodies.every((b) => b.length >= 64 && b.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(b)) ? blocks.length : 0;
}

/**
 * The Secret the RKE2 provider reads the CA certificate of the S3 endpoint from (key `ca.pem`), owned by
 * the Cluster. A Secret of its own, so that the certificate can change without the S3 keys being typed again.
 */
export function s3CaSecret(clusterName: string, namespace: string, clusterUid: string, pem: string, stamp: string): any {
  const suffix = `-etcd-s3-ca-${ stamp }`;
  const metadata: any = {
    name:   `${ clusterName.slice(0, 63 - suffix.length) }${ suffix }`,
    namespace,
    labels: { 'cluster.x-k8s.io/cluster-name': clusterName, [CREATED_BY_LABEL]: CREATED_BY_VALUE },
  };

  if (clusterUid) {
    metadata.ownerReferences = [{
      apiVersion: `${ API.cluster.group }/${ API.cluster.version }`, kind: API.cluster.kind, name: clusterName, uid: clusterUid
    }];
  }

  return {
    apiVersion: 'v1', kind: 'Secret', metadata, type: 'Opaque', stringData: { 'ca.pem': `${ pem.trim() }\n` }
  };
}

/**
 * The schedule is RKE2 server configuration: the RKE2 provider writes it into the configuration of new
 * control plane machines only, so a change replaces the control plane machines one by one.
 * `s3`: undefined leaves the S3 target as it is, null removes it, a target with the name of its Secret sets it.
 * `ca`: undefined leaves the CA certificate of the endpoint as it is, null removes it, a Secret reference sets it.
 */
export function schedulePatch(cron: string, retention: number, s3?: (S3Target & { secretName: string; secretNamespace: string }) | null, ca?: { name: string; namespace: string } | null): any {
  const backupConfig: any = { scheduleCron: cron.trim().replace(/\s+/g, ' '), retention: `${ retention }` };

  if (s3 === null) {
    backupConfig.s3 = null;
  } else if (s3) {
    backupConfig.s3 = {
      endpoint:           s3.endpoint.trim(),
      bucket:             s3.bucket.trim(),
      folder:             s3.folder.trim() || null,
      region:             s3.region.trim() || null,
      enforceSslVerify:   !s3.skipTlsVerify,
      s3CredentialSecret: { name: s3.secretName, namespace: s3.secretNamespace },
    };
  }
  if (ca !== undefined && s3 !== null) {
    // A merge patch: only the reference changes when the target itself stays as it is
    backupConfig.s3 = { ...(backupConfig.s3 || {}), endpointCAsecret: ca };
  }

  return { spec: { serverConfig: { etcd: { backupConfig } } } };
}

/** Name prefix RKE2 gives a snapshot taken with `rke2 etcd-snapshot save --name <prefix>` */
export const ON_DEMAND_PREFIX = 'on-demand';
export const SNAPSHOT_JOB_NAMESPACE = 'kube-system';
export const SNAPSHOT_JOB_LABEL = 'elemental.suse.com/etcd-snapshot';

/**
 * "Snapshot now": a Job in the workload cluster that runs `rke2 etcd-snapshot save` on one server node.
 * Neither Cluster API nor the RKE2 provider has an object for a snapshot on request, so this is the one
 * place where the page starts work on a node itself. The pod runs privileged on a control plane node and
 * enters the host's namespaces to call the node's own `rke2` binary; `image` only has to contain
 * `nsenter`. The Job removes itself an hour after it finished.
 */
export const SNAPSHOT_IMAGE = 'registry.suse.com/bci/bci-busybox:15.7';

export function snapshotJob(stamp: string, image: string = SNAPSHOT_IMAGE): any {
  const name = `elemental-etcd-snapshot-${ stamp }`;
  const command = `PATH=/var/lib/rancher/rke2/bin:/opt/rke2/bin:/usr/local/bin:/usr/bin:/bin:$PATH rke2 etcd-snapshot save --name ${ ON_DEMAND_PREFIX }`;

  return {
    apiVersion: 'batch/v1',
    kind:       'Job',
    metadata:   {
      name, namespace: SNAPSHOT_JOB_NAMESPACE, labels: { [SNAPSHOT_JOB_LABEL]: 'true', [CREATED_BY_LABEL]: CREATED_BY_VALUE }
    },
    spec: {
      backoffLimit:            0,
      ttlSecondsAfterFinished: 3600,
      template:                {
        metadata: { labels: { [SNAPSHOT_JOB_LABEL]: 'true' } },
        spec:     {
          restartPolicy: 'Never',
          hostPID:       true,
          hostNetwork:   true,
          nodeSelector:  { 'node-role.kubernetes.io/etcd': 'true' },
          tolerations:   [{ operator: 'Exists' }],
          containers:    [{
            name:            'snapshot',
            image,
            // Short options: BusyBox knows no long ones
            command:         ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--', 'sh', '-c', command],
            securityContext: { privileged: true },
          }],
        },
      },
    },
  };
}

// ---- Deleting snapshots taken on request ----

export const SNAPSHOT_DELETE_LABEL = 'elemental.suse.com/etcd-snapshot-delete';
/** Annotation of a delete Job with the names it deletes, separated by blanks */
export const SNAPSHOT_DELETE_NAMES = 'elemental.suse.com/etcd-snapshot-names';

const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

/** A snapshot name that can be handed to a shell as it is. RKE2's own names are of this form. */
export function validSnapshotName(name: string): boolean {
  return SNAPSHOT_NAME.test(`${ name || '' }`);
}

export interface OnDemandSnapshot {
  name: string;
  /** Node that has the snapshot as a file, '' when it is only in the bucket */
  node: string;
  onNode: boolean;
  inS3: boolean;
}

/**
 * Snapshots taken with "Snapshot now", one entry per snapshot: RKE2 records the file on the node and the
 * object in the bucket as two rows with the same snapshot name. Scheduled snapshots are not in the list:
 * retention removes them, and deleting one by hand is not offered.
 */
export function onDemandSnapshots(rows: SnapshotRow[]): OnDemandSnapshot[] {
  const byName: { [name: string]: OnDemandSnapshot } = {};

  rows.filter((r) => r.name.startsWith(`${ ON_DEMAND_PREFIX }-`) && validSnapshotName(r.name)).forEach((r) => {
    const e = byName[r.name] || (byName[r.name] = {
      name: r.name, node: '', onNode: false, inS3: false
    });

    if (r.s3) {
      e.inS3 = true;
    } else {
      e.onNode = true;
      e.node = r.node;
    }
  });

  return Object.values(byName);
}

/**
 * Deleting a snapshot: a Job in the workload cluster that runs `rke2 etcd-snapshot delete <name>` on a
 * server node, as "Snapshot now" runs `save`. RKE2 removes the file from that node and, when an S3 target
 * is configured, the object from the bucket. `node`: the node that holds the file; '' runs the Job on any
 * server node, which is enough for a snapshot that is only in the bucket. Throws for a name that is not a
 * plain snapshot name: it becomes part of a shell command.
 */
export function snapshotDeleteJob(snapshotName: string, node: string, stamp: string, image: string = SNAPSHOT_IMAGE): any {
  if (!validSnapshotName(snapshotName)) {
    throw new Error(`not a snapshot name: ${ snapshotName }`);
  }
  const job = snapshotJob(stamp, image);
  const command = `PATH=/var/lib/rancher/rke2/bin:/opt/rke2/bin:/usr/local/bin:/usr/bin:/bin:$PATH rke2 etcd-snapshot delete ${ snapshotName }`;
  const container = job.spec.template.spec.containers[0];

  job.metadata.name = `elemental-etcd-snapshot-delete-${ stamp }`;
  job.metadata.labels = { [SNAPSHOT_DELETE_LABEL]: 'true', [CREATED_BY_LABEL]: CREATED_BY_VALUE };
  job.metadata.annotations = { [SNAPSHOT_DELETE_NAMES]: snapshotName };
  job.spec.template.metadata.labels = { [SNAPSHOT_DELETE_LABEL]: 'true' };
  container.name = 'delete';
  container.command = [...container.command.slice(0, -1), command];
  if (node) {
    job.spec.template.spec.nodeSelector = { ...job.spec.template.spec.nodeSelector, 'kubernetes.io/hostname': node };
  }

  return job;
}

/** Names the delete Jobs are working on, or failed to delete: running and failed Jobs by snapshot name. */
export function snapshotDeletes(jobs: any[] | null | undefined): { [name: string]: SnapshotJobState } {
  const out: { [name: string]: SnapshotJobState } = {};

  [...(jobs || [])].sort((a, b) => `${ a?.metadata?.creationTimestamp }`.localeCompare(`${ b?.metadata?.creationTimestamp }`)).forEach((j) => {
    `${ j?.metadata?.annotations?.[SNAPSHOT_DELETE_NAMES] || '' }`.split(/\s+/).filter((n) => !!n).forEach((n) => {
      out[n] = snapshotJobState(j);
    });
  });

  return out;
}

export type SnapshotJobState = 'running' | 'done' | 'failed';

export function snapshotJobState(job: any): SnapshotJobState {
  if (Number(job?.status?.succeeded) > 0) {
    return 'done';
  }
  if (Number(job?.status?.failed) > 0 || (job?.status?.conditions || []).some((c: any) => c.type === 'Failed' && c.status === 'True')) {
    return 'failed';
  }

  return 'running';
}
