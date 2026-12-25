/**
 * Clusters made from a ClusterClass ("create from a template"; design note design/clusterclass.md of the project).
 *
 * A class-made cluster is ONE Cluster API object, a Cluster whose spec.topology names a ClusterClass, plus the
 * Secrets that hold credentials. Cluster API's topology controller makes the other objects and keeps them as the
 * class and the variables say. Two things follow for this extension:
 *
 *  - Create writes that one Cluster (buildClassObjects) instead of the eight to eleven objects of buildObjects.
 *  - Every later change goes through the Cluster (the *Topology functions below). A direct write to an object the
 *    controller owns (scale a MachineDeployment, a new machine template, a patch of the RKE2ControlPlane) is put
 *    back by the controller, or worse: an edited machine template makes it start a replacement (nodeImageBlocked).
 *
 * The class this is written for is clusterclass/elemental3-harvester.yaml of the project; a template is a copy of
 * it that pins values (classOptions). Plain data in, plain data out; nothing here talks to a server.
 */
import {
  API, ApiRef, BuildOptions, CREATED_BY_LABEL, CREATED_BY_VALUE, CREATOR_ANNOTATION, DEFAULT_UNHEALTHY_MINUTES, HARVESTER_CLUSTER_ANNOTATION,
  IMPORT_LABEL, NODE_STARTUP_SECONDS, RELEASE_ANNOTATION, WizardObject, WizardValues, buildObjects, identityAnnotations, names, registriesYaml,
  usesLoadBalancer
} from './objects';
import { S3Target } from './manage';
import { NodeImage, nodeImagesOfRelease } from './nodeimage';
import { ReleaseRef, manifestRef } from './release';

export const CLASS_API: ApiRef = {
  group: 'cluster.x-k8s.io', version: 'v1beta2', resource: 'clusterclasses', kind: 'ClusterClass'
};

/**
 * The switch: "create from a template" is offered only when this is true AND at least one usable class can be
 * listed. With no class installed, or no right to list classes, the form is exactly what it was.
 */
export const CLASS_CREATE = true;

/**
 * Where published templates live: a namespace only an administrator writes to (design note section 9, option A).
 * Classes in the namespace the cluster is created in are listed as well (option B: a tenant's own classes).
 */
export const TEMPLATE_NAMESPACE = 'e3p-templates';

/** A class says it is one of ours with this label; nothing else is offered as a template */
export const CLASS_LABEL = 'elemental.suse.com/cluster-class';
export const CLASS_LABEL_VALUE = 'harvester';
/** Text shown for a template in the form; the class's name when absent */
export const CLASS_TITLE_ANNOTATION = 'elemental.suse.com/template-title';
/** The Kubernetes version of the image a template fixes, when it fixes the image (else spec.kubernetesVersions with one entry) */
export const CLASS_VERSION_ANNOTATION = 'elemental.suse.com/kubernetes-version';

export const WORKER_CLASS = 'workers';
/** Name of the form's one worker pool in the topology; with the class's naming it becomes <cluster>-md-0, as the form names it */
export const POOL_NAME = 'md-0';

export const TOPOLOGY_OWNED_LABEL = 'topology.cluster.x-k8s.io/owned';
export const TOPOLOGY_POOL_LABEL = 'topology.cluster.x-k8s.io/deployment-name';

/** Variables of the class this form can fill. A class that REQUIRES another one cannot be used from the form. */
export const KNOWN_VARIABLES = [
  'vmNamespace', 'image', 'network', 'sshKeyPair', 'controlPlaneMachine', 'workerMachine', 'controlPlaneEndpoint', 'cloudProvider', 'registry',
  'etcdSnapshots', 'workerLabels', 'certificateRotation',
];

// ---- Is this cluster class-made? ----

export interface ClassRef { name: string; namespace: string }

/** The class a Cluster was made from; null for a cluster whose objects were written one by one. */
export function classRefOf(cluster: any): ClassRef | null {
  const ref = cluster?.spec?.topology?.classRef;
  const name = `${ ref?.name || '' }`;

  return name ? { name, namespace: `${ ref?.namespace || cluster?.metadata?.namespace || '' }` } : null;
}

export function isClassMade(cluster: any): boolean {
  return !!classRefOf(cluster);
}

// ---- Templates: which classes can be chosen, and what each one fixes ----

export interface ClassOption {
  /** <namespace>/<name> */
  key: string;
  name: string;
  namespace: string;
  title: string;
  /** Form fields the template decides: the field is not shown. A value is known when the class pins the variable to it */
  fixed: Record<string, { known: boolean; value?: any }>;
  /** Kubernetes version the template fixes; '' when the form's release choice decides */
  version: string;
  /** Release manifest the template records; '' when the form's release choice decides */
  releaseManifest: string;
  /** Has the worker class the form's pool uses */
  workers: boolean;
  /** Why the form cannot create from it; empty when it can. Codes under elemental3.template.unusable */
  problems: { code: string; params?: any }[];
}

/** Form field -> [variable, property] it is written to */
const FIELD_VARIABLE: Record<string, [string, string?]> = {
  vmNamespace:           ['vmNamespace'],
  image:                 ['image'],
  network:               ['network'],
  sshKeyPair:            ['sshKeyPair'],
  'controlPlane.cpu':    ['controlPlaneMachine', 'cpu'],
  'controlPlane.memory': ['controlPlaneMachine', 'memoryGi'],
  'controlPlane.disk':   ['controlPlaneMachine', 'diskGi'],
  'workers.cpu':         ['workerMachine', 'cpu'],
  'workers.memory':      ['workerMachine', 'memoryGi'],
  'workers.disk':        ['workerMachine', 'diskGi'],
  endpointMode:          ['controlPlaneEndpoint', 'mode'],
  cloudProvider:         ['cloudProvider'],
  registry:              ['registry'],
};

function pinnedValue(schema: any): { pinned: boolean; value?: any } {
  const e = schema?.enum;

  return Array.isArray(e) && e.length === 1 ? { pinned: true, value: e[0] } : { pinned: false };
}

/**
 * What a class fixes. A template pins a value in one of two ways (design note section 9): the variable allows one
 * value only (`enum` with one entry: the value is known and shown), or the variable is gone and the value is
 * written into the class's template object (the value is not known here; the field is simply not asked for).
 */
export function classOption(cls: any): ClassOption {
  const variables: any[] = Array.isArray(cls?.spec?.variables) ? cls.spec.variables : [];
  const byName: Record<string, any> = {};

  variables.forEach((v) => {
    byName[v?.name] = v;
  });
  const fixed: ClassOption['fixed'] = {};

  Object.keys(FIELD_VARIABLE).forEach((field) => {
    const [variable, property] = FIELD_VARIABLE[field];
    const def = byName[variable];

    if (!def) {
      fixed[field] = { known: false };

      return;
    }
    const schema = def.schema?.openAPIV3Schema;
    const whole = pinnedValue(schema);
    const part = property ? pinnedValue(schema?.properties?.[property]) : { pinned: false };

    if (whole.pinned) {
      fixed[field] = { known: true, value: property ? whole.value?.[property] : whole.value };
    } else if (property && (part.pinned || !schema?.properties?.[property])) {
      fixed[field] = part.pinned ? { known: true, value: part.value } : { known: false };
    }
  });

  const versions: string[] = Array.isArray(cls?.spec?.kubernetesVersions) ? cls.spec.kubernetesVersions : [];
  const annotations = cls?.metadata?.annotations || {};
  const version = `${ annotations[CLASS_VERSION_ANNOTATION] || (versions.length === 1 ? versions[0] : '') }`;
  const problems: ClassOption['problems'] = [];
  const unknown = variables.filter((v) => v?.required === true && !KNOWN_VARIABLES.includes(v?.name)).map((v) => `${ v?.name }`);

  if (unknown.length) {
    problems.push({ code: 'unknownVariables', params: { variables: unknown.join(', ') } });
  }
  if (fixed.image && !version) {
    // The image decides which Kubernetes runs and the Cluster must name the same version: a template that fixes
    // the image has to say which version that is
    problems.push({ code: 'imageWithoutVersion' });
  }
  const name = `${ cls?.metadata?.name || '' }`;
  const namespace = `${ cls?.metadata?.namespace || '' }`;

  return {
    key:             `${ namespace }/${ name }`,
    name,
    namespace,
    title:           `${ annotations[CLASS_TITLE_ANNOTATION] || name }`,
    fixed,
    version,
    releaseManifest: `${ annotations[RELEASE_ANNOTATION] || '' }`,
    workers:         (cls?.spec?.workers?.machineDeployments || []).some((m: any) => m?.class === WORKER_CLASS),
    problems,
  };
}

/**
 * The templates the form offers for a cluster in `namespace`: classes with our label, in the template namespace or
 * in the cluster's own; usable ones first, then by title. A class that is being deleted is left out.
 */
export function classOptions(classes: any[] | null | undefined, namespace: string, templateNamespace: string = TEMPLATE_NAMESPACE): ClassOption[] {
  return (classes || [])
    .filter((c) => c?.metadata?.labels?.[CLASS_LABEL] === CLASS_LABEL_VALUE && !c?.metadata?.deletionTimestamp)
    .filter((c) => [templateNamespace, namespace].includes(c?.metadata?.namespace))
    .map(classOption)
    .sort((a, b) => (a.problems.length ? 1 : 0) - (b.problems.length ? 1 : 0) || a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
}

/** The form's values with everything the template fixes to a known value put in (for the texts and the validation). */
export function withFixedValues(v: WizardValues, option: ClassOption | null): WizardValues {
  if (!option) {
    return v;
  }
  const out: any = JSON.parse(JSON.stringify(v));

  Object.keys(option.fixed).forEach((field) => {
    const f = option.fixed[field];

    if (!f.known || f.value === undefined) {
      return;
    }
    if (field === 'registry') {
      return;
    }
    const [a, b] = field.split('.');

    if (b) {
      out[a][b] = f.value;
    } else {
      out[a] = f.value;
    }
  });
  if (option.version) {
    out.kubernetesVersion = option.version;
  }
  if (option.releaseManifest) {
    out.releaseManifest = option.releaseManifest;
  }

  return out;
}

/** Validation errors (objects.validate) that do not apply because the template decides the field. */
export function fixedField(option: ClassOption | null, field: string): boolean {
  if (!option) {
    return false;
  }
  if (field === 'kubernetesVersion') {
    return !!option.version;
  }
  if (field === 'controlPlaneHost') {
    return !!option.fixed.endpointMode;
  }
  if (field.startsWith('registry.')) {
    return !!option.fixed.registry;
  }

  return !!option.fixed[field];
}

// ---- Create ----

/** The variables of the Cluster: what the form holds, without what the template fixes and without defaults. */
export function classVariables(v: WizardValues, option: ClassOption): { name: string; value: any }[] {
  const out: { name: string; value: any }[] = [];
  const open = (field: string) => !option.fixed[field];

  (['vmNamespace', 'image', 'network', 'sshKeyPair'] as (keyof WizardValues)[]).forEach((field) => {
    if (open(field)) {
      out.push({ name: field, value: v[field] });
    }
  });
  const machine = (variable: string, pool: 'controlPlane' | 'workers') => {
    const value: any = {};

    ([['cpu', 'cpu'], ['memory', 'memoryGi'], ['disk', 'diskGi']] as ['cpu' | 'memory' | 'disk', string][]).forEach(([field, property]) => {
      if (open(`${ pool }.${ field }`)) {
        value[property] = Number(v[pool][field]);
      }
    });
    if (Object.keys(value).length) {
      out.push({ name: variable, value });
    }
  };

  machine('controlPlaneMachine', 'controlPlane');
  machine('workerMachine', 'workers');
  if (open('endpointMode') && !usesLoadBalancer(v)) {
    out.push({ name: 'controlPlaneEndpoint', value: { mode: 'address', host: v.controlPlaneHost } });
  }
  if (open('cloudProvider') && v.cloudProvider === 'harvester') {
    out.push({ name: 'cloudProvider', value: 'harvester' });
  }
  // The form makes the registry file itself (it may hold credentials) and the class takes it from the Secret
  if (open('registry') && registriesYaml(v.registry)) {
    out.push({ name: 'registry', value: { fromSecret: true } });
  }

  return out;
}

/**
 * Whether the cloud provider's credential has to be made: the form's choice, or a template that pins the variable
 * to harvester (`v` holds the pinned value then: withFixedValues). A template that removed the variable and wrote
 * harvester into its own objects cannot be recognised here: such a template must pin by value.
 */
export function needsCloudConfig(v: WizardValues, option: ClassOption | null): boolean {
  const f = option?.fixed.cloudProvider;

  return v.cloudProvider === 'harvester' && !(f && !f.known);
}

/** The health check part of a pool in the topology: null when the class's own values apply (on, five minutes). */
export function poolHealthCheck(on: boolean, minutes: number = DEFAULT_UNHEALTHY_MINUTES): any | null {
  if (!on) {
    return { enabled: false };
  }
  if (minutes === DEFAULT_UNHEALTHY_MINUTES) {
    return null;
  }
  const timeoutSeconds = minutes * 60;

  return {
    enabled: true,
    checks:  {
      nodeStartupTimeoutSeconds: NODE_STARTUP_SECONDS,
      unhealthyNodeConditions:   [{
        type: 'Ready', status: 'False', timeoutSeconds
      }, {
        type: 'Ready', status: 'Unknown', timeoutSeconds
      }],
    },
  };
}

/**
 * The objects of a class-made cluster in the order they are written: the Cluster, then the Secrets it needs
 * (identity always; the cloud provider's credential and the registry file when asked for), owned by the Cluster
 * once its UID is known. The Secrets are exactly the ones buildObjects makes: the class refers to them by the
 * same names.
 *
 * What the form records about the identity (token name, expiry) goes on the Cluster: the HarvesterCluster, where
 * buildObjects puts it, does not exist yet and belongs to the topology controller.
 */
export function buildClassObjects(v: WizardValues, opts: BuildOptions, option: ClassOption): WizardObject[] {
  const n = names(v.name);
  const annotations: any = {};

  if (v.releaseManifest) {
    annotations[RELEASE_ANNOTATION] = v.releaseManifest;
  }
  if (v.creatorId) {
    annotations[CREATOR_ANNOTATION] = v.creatorId;
  }
  if (v.harvesterClusterId) {
    annotations[HARVESTER_CLUSTER_ANNOTATION] = v.harvesterClusterId;
  }
  Object.assign(annotations, identityAnnotations({
    kubeconfig: opts.kubeconfig, name: opts.identity?.name || '', expiresAt: opts.identity?.expiresAt || ''
  }));

  const pool: any = {
    class: WORKER_CLASS, name: POOL_NAME, replicas: v.workers.count
  };
  const check = poolHealthCheck(v.autoReplace !== false, v.autoReplaceMinutes || DEFAULT_UNHEALTHY_MINUTES);

  if (check) {
    pool.healthCheck = check;
  }
  const classRef: any = { name: option.name };

  if (option.namespace && option.namespace !== v.namespace) {
    classRef.namespace = option.namespace;
  }

  const cluster = {
    apiVersion: `${ API.cluster.group }/${ API.cluster.version }`,
    kind:       API.cluster.kind,
    metadata:   {
      name:      n.cluster,
      namespace: v.namespace,
      labels:    { [IMPORT_LABEL]: 'true', [CREATED_BY_LABEL]: CREATED_BY_VALUE },
      annotations,
    },
    spec: {
      clusterNetwork: {
        pods:     { cidrBlocks: ['10.42.0.0/16'] },
        services: { cidrBlocks: ['10.43.0.0/16'] },
      },
      topology: {
        classRef,
        version:      v.kubernetesVersion,
        controlPlane: { replicas: v.controlPlane.count },
        // The pool is written with 0 machines too, as the form does: the cluster page scales what exists
        ...(option.workers ? { workers: { machineDeployments: [pool] } } : {}),
        variables:    classVariables(v, option),
      },
    },
  };
  const wanted = ['identity'];

  if (needsCloudConfig(v, option)) {
    wanted.push('cloudConfig');
  }
  if (!option.fixed.registry && registriesYaml(v.registry)) {
    wanted.push('registries');
  }
  const secrets = buildObjects(v, opts).filter((o) => wanted.includes(o.key));

  return [{
    key: 'cluster', api: API.cluster, object: cluster
  }, ...secrets];
}

// ---- Later changes: all of them one write to the Cluster ----

/**
 * A change of the topology as a JSON patch: the whole spec.topology is replaced by the changed copy, after a test
 * of the resourceVersion that was read. Somebody else's change in between (the controller writes defaults and
 * references into the Cluster) makes the API server refuse the patch instead of losing either change; the page
 * then reads again.
 */
export function topologyPatch(cluster: any, change: (topology: any) => void): any[] {
  const topology = JSON.parse(JSON.stringify(cluster?.spec?.topology || {}));

  change(topology);

  return [{
    op: 'test', path: '/metadata/resourceVersion', value: `${ cluster?.metadata?.resourceVersion || '' }`
  }, {
    op: 'replace', path: '/spec/topology', value: topology
  }];
}

/** Name of a MachineDeployment's pool in the topology: the controller's label, else the name without the cluster's. */
export function topologyPoolName(md: any, clusterName: string): string {
  const label = md?.metadata?.labels?.[TOPOLOGY_POOL_LABEL];
  const name = `${ md?.metadata?.name || '' }`;

  return `${ label || (name.startsWith(`${ clusterName }-`) ? name.slice(clusterName.length + 1) : name) }`;
}

function poolOf(topology: any, poolName: string): any {
  const pool = (topology?.workers?.machineDeployments || []).find((m: any) => m?.name === poolName);

  if (!pool) {
    throw new Error(`the cluster's topology has no worker pool "${ poolName }"`);
  }

  return pool;
}

function setVariable(list: any[], name: string, value: any): any[] {
  const rest = (list || []).filter((x: any) => x?.name !== name);

  return value === undefined ? rest : [...rest, { name, value }];
}

function variableOf(list: any[] | undefined, name: string): any {
  return (list || []).find((x: any) => x?.name === name)?.value;
}

/** Scale: `poolName` '' is the control plane. */
export function scaleTopology(cluster: any, poolName: string, replicas: number): any[] {
  return topologyPatch(cluster, (t) => {
    if (poolName) {
      poolOf(t, poolName).replicas = replicas;
    } else {
      t.controlPlane = { ...(t.controlPlane || {}), replicas };
    }
  });
}

/**
 * Another machine size for one worker pool: the pool's own value of the variable workerMachine. The disk is kept
 * (the page does not offer to change it: a smaller disk than the image cannot work). Cluster API replaces the
 * pool's machines one by one, as with the new template the page writes for other clusters.
 */
export function resizeTopology(cluster: any, poolName: string, to: { cpu: number; memory: number }, diskGi: number): any[] {
  return topologyPatch(cluster, (t) => {
    const pool = poolOf(t, poolName);
    const overrides = pool.variables?.overrides || [];

    pool.variables = {
      ...(pool.variables || {}),
      overrides: setVariable(overrides, 'workerMachine', {
        cpu: to.cpu, memoryGi: to.memory, diskGi
      }),
    };
  });
}

/** Automatic replacement of a pool's failed machines on or off, with the minutes a node may be not ready. */
export function autoReplaceTopology(cluster: any, poolName: string, on: boolean, minutes: number = DEFAULT_UNHEALTHY_MINUTES): any[] {
  return topologyPatch(cluster, (t) => {
    const pool = poolOf(t, poolName);
    const check = poolHealthCheck(on, minutes);

    if (check) {
      pool.healthCheck = check;
    } else {
      delete pool.healthCheck;
    }
  });
}

/** Node labels of one worker pool (key=value each): the pool's own value of the variable workerLabels. */
export function relabelTopology(cluster: any, poolName: string, labels: string[]): any[] {
  return topologyPatch(cluster, (t) => {
    const pool = poolOf(t, poolName);

    pool.variables = { ...(pool.variables || {}), overrides: setVariable(pool.variables?.overrides || [], 'workerLabels', [...labels]) };
  });
}

/** Labels a pool has in the topology: its own, else the cluster's; undefined when neither is set (the class's default: none). */
export function topologyPoolLabels(cluster: any, poolName: string): string[] {
  const t = cluster?.spec?.topology;
  const pool = (t?.workers?.machineDeployments || []).find((m: any) => m?.name === poolName);
  const own = variableOf(pool?.variables?.overrides, 'workerLabels');
  const all = variableOf(t?.variables, 'workerLabels');

  return (Array.isArray(own) ? own : Array.isArray(all) ? all : []).map((x: any) => `${ x }`);
}

/**
 * Certificate rotation by replacing the machines (manage.ts, rotatePatches): the control plane by the variable
 * certificateRotation (the class records it as the node annotation the page uses on other clusters), each worker
 * pool by its rollout.after, Cluster API's own field.
 */
export function rotateTopology(cluster: any, scope: 'all' | 'controlPlane' | 'workers', stamp: string): any[] {
  return topologyPatch(cluster, (t) => {
    if (scope !== 'workers') {
      t.variables = setVariable(t.variables || [], 'certificateRotation', stamp);
    }
    if (scope !== 'controlPlane') {
      (t.workers?.machineDeployments || []).forEach((pool: any) => {
        pool.rollout = { ...(pool.rollout || {}), after: stamp };
      });
    }
  });
}

/** When the control plane's certificates were last asked to be rotated; '' when never. */
export function topologyRotation(cluster: any): string {
  return `${ variableOf(cluster?.spec?.topology?.variables, 'certificateRotation') || '' }`;
}

/**
 * The snapshot schedule and target: the variable etcdSnapshots. Same arguments as manage.ts schedulePatch:
 * `s3` undefined leaves the target as it is, null removes it; `ca` undefined leaves the CA Secret as it is, null
 * removes it. The Secrets are in the Cluster's namespace (the class says so), so only their names are written.
 * A change replaces the control plane machines one by one, as on other clusters.
 */
export function scheduleTopology(cluster: any, cron: string, retention: number, s3?: (S3Target & { secretName: string }) | null, ca?: { name: string } | null): any[] {
  return topologyPatch(cluster, (t) => {
    const current = variableOf(t.variables, 'etcdSnapshots') || {};
    const value: any = { scheduleCron: cron.trim().replace(/\s+/g, ' '), retention };
    let target: any = current.s3?.endpoint ? { ...current.s3 } : null;

    if (s3 === null) {
      target = null;
    } else if (s3) {
      target = {
        endpoint:         s3.endpoint.trim(),
        bucket:           s3.bucket.trim(),
        folder:           s3.folder.trim(),
        region:           s3.region.trim(),
        skipTlsVerify:    !!s3.skipTlsVerify,
        credentialSecret: s3.secretName,
        caSecret:         target?.caSecret || '',
      };
    }
    if (target && ca !== undefined) {
      target.caSecret = ca ? ca.name : '';
    }
    if (target) {
      value.s3 = target;
    }
    t.variables = setVariable(t.variables || [], 'etcdSnapshots', value);
  });
}

// ---- What is NOT done on a class-made cluster ----

/**
 * "New machines start at release X" (nodeimage.ts: the image name inside the existing machine template is
 * replaced) must not be offered on a class-made cluster. The templates belong to the topology controller. It
 * would find a template that differs from what class and variables say, make a new one from the variables,
 * which name the OLD image, and point the pool at it: every machine of the pool would be replaced by one with
 * the old image. The only way to change the image of such a cluster is the variable, and that is the upgrade by
 * replacement (replacePlan).
 */
export function nodeImageBlocked(cluster: any): boolean {
  return isClassMade(cluster);
}

// ---- Upgrade by replacing every machine (J-UPGRADE-10) ----

export interface ReplaceFacts {
  cluster: any;
  /** The release to go to, with the Kubernetes version it contains ('' when the catalog does not say) */
  target: (ReleaseRef & { kubernetes?: string }) | null;
  /** Disk images of the cluster's Harvester (null: could not be read) */
  images: any[] | null | undefined;
  /** Kubelet versions of the cluster's nodes, as reported (null: could not be read) */
  kubelets: string[] | null;
  /** An upgrade in place is running (the Release in the cluster is neither applied nor failed) */
  upgradeRunning: boolean;
  /** Cluster API is replacing machines, or a restore is running */
  rolloutRunning: boolean;
}

export interface ReplacePlan {
  /** Why not, as codes under elemental3.replaceUpgrade.block; empty when it can start */
  blocks: { code: string; params?: any }[];
  image: NodeImage | null;
  version: string;
  from: { image: string; version: string };
  /** The one change of the Cluster: version and image together. null when blocked */
  patch: any[] | null;
}

/** A Kubernetes version as RKE2 writes it (v1.37.2+rke2r1) as numbers; null when it is not one. */
export function kubernetesParts(version: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[+-]rke2r(\d+))?/.exec(`${ version || '' }`.trim());

  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] || 0)] : null;
}

/** <0, 0, >0 like a comparator; versions that cannot be read compare as equal. */
export function compareKubernetes(a: string, b: string): number {
  const x = kubernetesParts(a);
  const y = kubernetesParts(b);

  if (!x || !y) {
    return 0;
  }
  for (let i = 0; i < 4; i++) {
    if (x[i] !== y[i]) {
      return x[i] - y[i];
    }
  }

  return 0;
}

// ---- Rebuild of the control plane after upgrades in place (restore page; design/clusterclass.md section 4a) ----

export interface RebuildVersionGap {
  /** Kubernetes version new machines of the cluster are made with (the Cluster's topology version) */
  made: string;
  /** Newest Kubernetes version the cluster is known to run, or to have run when its snapshots were listed */
  runs: string;
}

/**
 * The unsafe case of a rebuild: a class-made cluster that was upgraded IN PLACE ACROSS A MINOR VERSION.
 *
 * A rebuild after the loss of every control plane machine makes the new machines from what the Cluster names: the
 * image and the version it was created with, or last upgraded to by replacement. An upgrade in place changes
 * neither. The rebuilt control plane would start that older Kubernetes on etcd data written by the newer one. Across
 * a minor version Kubernetes does not support that. A plain cluster has a cure (its control plane template can be
 * pointed at another image); a class-made cluster has none until it is upgraded by replacement once.
 *
 * `ran` is every version the caller knows of, in any order, unreadable entries allowed: the kubelets of the nodes,
 * those the Machine objects record (readable while the cluster is not), and the releases applied in place (a
 * release is named after the Kubernetes version it contains: 1.37.2-32.1 holds v1.37.2).
 *
 * null: not class-made, nothing readable, or no minor version between them (a patch version apart rebuilt twice
 * in the lab on plain clusters; the existing "release behind" text covers it).
 */
export function rebuildVersionGap(cluster: any, ran: (string | null | undefined)[] | null | undefined): RebuildVersionGap | null {
  if (!isClassMade(cluster)) {
    return null;
  }
  const made = `${ cluster?.spec?.topology?.version || '' }`;
  const from = kubernetesParts(made);

  if (!from) {
    return null;
  }
  let runs = '';

  for (const v of ran || []) {
    const text = `${ v || '' }`.trim();

    if (kubernetesParts(text) && (!runs || compareKubernetes(text, runs) > 0)) {
      runs = text;
    }
  }
  const to = kubernetesParts(runs);

  if (!to || to[0] < from[0] || (to[0] === from[0] && to[1] <= from[1])) {
    return null;
  }

  return { made, runs };
}

/**
 * Whether a class-made cluster can be upgraded to `target` by replacing every machine, and the change that does
 * it. The checks are rule 3 of the design note (section 5):
 *
 *  - the release has a node image on this Harvester (the image annotation the create form reads), and the
 *    Kubernetes version it contains is known: both come from one source, the release, so they cannot disagree;
 *  - nothing else is replacing or upgrading nodes;
 *  - the target is not below what any node runs (after upgrades in place the Cluster names an older version than
 *    the nodes run, and Cluster API would accept "one minor up from the recorded version" as an upgrade);
 *  - Cluster API accepts the step from the version the Cluster records (no minor skipped, no way back).
 *
 * The caller writes the Release with upgradeStrategy Replace FIRST (replaceRelease) and this patch second.
 */
export function replacePlan(f: ReplaceFacts): ReplacePlan {
  const t = f.cluster?.spec?.topology || {};
  const from = { image: `${ variableOf(t.variables, 'image') || '' }`, version: `${ t.version || '' }` };
  const blocks: ReplacePlan['blocks'] = [];
  const vmNamespace = `${ variableOf(t.variables, 'vmNamespace') || '' }`;
  const version = `${ f.target?.kubernetes || '' }`;
  let image: NodeImage | null = null;

  if (!isClassMade(f.cluster)) {
    blocks.push({ code: 'notClassMade' });
  }
  if (!f.target?.version) {
    blocks.push({ code: 'noTarget' });
  } else {
    if (!from.image) {
      // The template fixes the image: there is nothing in the Cluster to change
      blocks.push({ code: 'imageFixed' });
    }
    image = nodeImagesOfRelease(f.images, f.target, vmNamespace)[0] || null;
    if (!image) {
      blocks.push({ code: f.images ? 'noImage' : 'imagesUnknown', params: { release: f.target.version, namespace: vmNamespace } });
    }
    if (!version) {
      blocks.push({ code: 'noVersion', params: { release: f.target.version } });
    }
  }
  if (f.upgradeRunning) {
    blocks.push({ code: 'upgradeRunning' });
  }
  if (f.rolloutRunning) {
    blocks.push({ code: 'rolloutRunning' });
  }
  if (version) {
    if (!f.kubelets || !f.kubelets.length) {
      blocks.push({ code: 'nodesUnknown' });
    } else {
      const newest = [...f.kubelets].sort(compareKubernetes).pop() as string;

      if (compareKubernetes(version, newest) < 0) {
        blocks.push({ code: 'belowNodes', params: { version, running: newest } });
      }
    }
    const a = kubernetesParts(from.version);
    const b = kubernetesParts(version);

    if (a && b && compareKubernetes(version, from.version) < 0) {
      blocks.push({ code: 'belowRecorded', params: { version, recorded: from.version } });
    } else if (a && b && (b[0] !== a[0] || b[1] > a[1] + 1)) {
      blocks.push({ code: 'minorSkipped', params: { version, recorded: from.version } });
    }
  }
  if (image && version && image.name === from.image && version === from.version) {
    blocks.push({ code: 'nothingToDo' });
  }
  let patch: any[] | null = null;

  if (!blocks.length && image && f.target) {
    patch = topologyPatch(f.cluster, (topology) => {
      topology.version = version;
      topology.variables = setVariable(topology.variables || [], 'image', (image as NodeImage).name);
    });
    // The release the machines are made from: what the page compares the applied release with (and what tells it
    // that new machines would be older than the cluster)
    const manifest = manifestRef(f.target);

    patch.push(f.cluster?.metadata?.annotations ? {
      op: 'add', path: `/metadata/annotations/${ RELEASE_ANNOTATION.replace(/~/g, '~0').replace(/\//g, '~1') }`, value: manifest
    } : {
      op: 'add', path: '/metadata/annotations', value: { [RELEASE_ANNOTATION]: manifest }
    });
  }

  return {
    blocks, image, version, from, patch
  };
}

/**
 * The Release that goes with an upgrade by replacement: the Lifecycle Manager then makes no upgrade plans,
 * removes those of an earlier release, waits until every node runs the release and goes on with the charts.
 * `release` is what buildRelease returned for the target.
 */
export function replaceRelease(release: any): any {
  return { ...release, spec: { ...(release?.spec || {}), upgradeStrategy: 'Replace' } };
}

/** The strategy a Release names; InPlace when it names none. */
export function releaseStrategy(release: any): 'InPlace' | 'Replace' {
  return release?.spec?.upgradeStrategy === 'Replace' ? 'Replace' : 'InPlace';
}

/**
 * Where a replacement stands, from the Cluster's conditions: Cluster API reports the topology as reconciled when
 * every object is what the Cluster asks for and no machine is left to replace.
 */
export function replaceProgress(cluster: any, machines: any[] | null | undefined): { done: boolean; replaced: number; total: number; message: string } {
  const t = cluster?.spec?.topology || {};
  const all = machines || [];
  const replaced = all.filter((m) => m?.spec?.version === t.version && !m?.metadata?.deletionTimestamp).length;
  const condition = (cluster?.status?.conditions || []).find((c: any) => c?.type === 'TopologyReconciled');
  const rollingOut = (cluster?.status?.conditions || []).some((c: any) => c?.type === 'RollingOut' && c?.status === 'True');

  return {
    done:    condition?.status === 'True' && !rollingOut && all.length > 0 && replaced === all.length,
    replaced,
    total:   all.length,
    message: condition?.status === 'True' ? '' : `${ condition?.message || '' }`,
  };
}

/** The pools of a cluster as the page reads them, to know which machine template each machine is made from */
export interface ReplacementPools {
  controlPlane: any;
  machineDeployments: any[] | null | undefined;
  /** The machine templates (HarvesterMachineTemplate) of the namespace by name; null when they could not be read */
  templates: Record<string, any> | null | undefined;
}

export interface ReplacementProgress {
  done: boolean;
  replaced: number;
  total: number;
  message: string;
  /** 'machine': replaced = new machines of the target; 'version': the templates are unknown, counted by version only */
  by: 'machine' | 'version';
  /** The node image the Cluster names (the target of the replacement) */
  image: string;
}

const MACHINE_CONTROL_PLANE_LABEL = 'cluster.x-k8s.io/control-plane';
const MACHINE_DEPLOYMENT_LABEL = 'cluster.x-k8s.io/deployment-name';

function createdAt(o: any): number {
  const t = Date.parse(`${ o?.metadata?.creationTimestamp || '' }`);

  return Number.isNaN(t) ? NaN : t;
}

/**
 * Where a replacement stands, counted by MACHINE, not by Kubernetes version (L49, finding 2: "4 of 4 are machines of
 * v1.37.2" before any machine was replaced, because a release that changes only the node image keeps the version).
 *
 * A machine counts as replaced when it is a NEW machine of the target: it runs the Kubernetes version the Cluster
 * names, and it was made from the current machine template of its pool, and that template names the node image the
 * Cluster names. "Made from the current template" is read from the times Cluster API gives: Cluster API makes a new
 * machine template when the image changes (template rotation) and points the pool at it, so a machine created
 * before that template cannot have been made from it. This is the same fact the Lifecycle Manager counts since
 * 0.3.1-e3p.22 (a node runs the target kubelet and the operating system image of the release), read from the
 * management cluster instead of from the nodes, so the line is right also while the workload cluster cannot be read.
 *
 * When the templates cannot be read the count falls back to the version (by: 'version'), and the page says so.
 */
export function replacementProgress(cluster: any, machines: any[] | null | undefined, pools: ReplacementPools): ReplacementProgress {
  const byVersion = replaceProgress(cluster, machines);
  const t = cluster?.spec?.topology || {};
  const image = `${ variableOf(t.variables, 'image') || '' }`;

  // An empty list is what the page has when the templates could not be read: not a cluster without templates
  if (!pools?.templates || !Object.keys(pools.templates).length || !image) {
    return {
      ...byVersion, by: 'version', image
    };
  }
  const templates = pools.templates;
  const cpTemplate = pools.controlPlane?.spec?.machineTemplate?.spec?.infrastructureRef?.name || pools.controlPlane?.spec?.machineTemplate?.infrastructureRef?.name || '';
  const mdTemplate = (name: string) => `${ (pools.machineDeployments || []).find((md: any) => md?.metadata?.name === name)?.spec?.template?.spec?.infrastructureRef?.name || '' }`;
  const imageOf = (template: any) => `${ (template?.spec?.template?.spec?.volumes || []).find((v: any) => !!v?.imageName)?.imageName || '' }`;

  const isNew = (m: any) => {
    if (m?.metadata?.deletionTimestamp || m?.spec?.version !== t.version) {
      return false;
    }
    const labels = m?.metadata?.labels || {};
    const name = MACHINE_CONTROL_PLANE_LABEL in labels ? cpTemplate : mdTemplate(`${ labels[MACHINE_DEPLOYMENT_LABEL] || '' }`);
    const template = name ? templates[name] : null;

    if (!template || imageOf(template) !== image) {
      return false;
    }
    const made = createdAt(m);
    const rotated = createdAt(template);

    return !Number.isNaN(made) && !Number.isNaN(rotated) && made >= rotated;
  };
  const all = machines || [];
  const replaced = all.filter(isNew).length;

  return {
    ...byVersion,
    done: byVersion.done && replaced === all.length,
    replaced,
    by:   'machine',
    image,
  };
}

/**
 * The order in which Cluster API replaces the machines, for the text of the plan (L49, finding 3). The control plane
 * is replaced one machine at a time (the class's rolloutStrategy: maxSurge 1). Cluster API holds the worker pools back
 * until the control plane runs the new version only when the Kubernetes VERSION changes; for a target that changes only
 * the node image the worker pools are replaced at the same time as the control plane, one new machine per pool at a
 * time (MachineDeployment default: maxSurge 1, maxUnavailable 0).
 */
export function replaceOrder(plan: { version: string; from: { version: string } } | null | undefined): 'controlPlaneFirst' | 'together' {
  return plan && plan.version && plan.version !== plan.from?.version ? 'controlPlaneFirst' : 'together';
}
