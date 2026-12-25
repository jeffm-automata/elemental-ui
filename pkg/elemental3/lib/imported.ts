/**
 * Elemental 3 clusters that Rancher did not create (C56, J-MIGRATE-05).
 *
 * A cluster installed by hand (or by any tool) and brought into Rancher with "Import Existing" has no Cluster API
 * objects on the management cluster: no Cluster, no RKE2ControlPlane, no machines. What makes it an Elemental 3
 * cluster is inside it: the Elemental Lifecycle Manager and its Release API (releases.lifecycle.suse.com). The
 * extension reaches that API through Rancher's cluster proxy, as it does for the clusters it created, so the release,
 * the valid targets of the catalog and the upgrade (one Release object) work the same. Machine pools, scaling,
 * machine replacement, provisioning steps, snapshots and restore need the Cluster API objects and are not offered.
 */
import { appliedVersion, compareVersions } from './release';

/** Route segment that stands for "no namespace: imported". Never a Kubernetes namespace (those cannot start with _). */
export const IMPORTED_NS = '_imported';

/** Labels Rancher Turtles puts on Rancher's object of a cluster it imported from Cluster API objects. */
export const OWNER_LABEL = 'cluster-api.cattle.io/capi-cluster-owner';
export const OWNER_NS_LABEL = 'cluster-api.cattle.io/capi-cluster-owner-ns';

/** Rancher's object (management.cattle.io Cluster) was made by Turtles for Cluster API objects: not "imported" here. */
export function isCapiOwned(mgmt: any): boolean {
  const l = mgmt?.metadata?.labels || {};

  return !!l[OWNER_LABEL] && !!l[OWNER_NS_LABEL];
}

/**
 * A Rancher cluster that may be an imported Elemental 3 cluster, before its Release API is asked: not the management
 * cluster itself, not a Harvester, not one Turtles made for Cluster API objects (those are listed by their Cluster),
 * not being deleted.
 */
export function importCandidate(mgmt: any): boolean {
  const id = `${ mgmt?.id || mgmt?.metadata?.name || '' }`;

  return !!id && id !== 'local' && mgmt?.status?.provider !== 'harvester' && !isCapiOwned(mgmt) && !mgmt?.metadata?.deletionTimestamp;
}

export type ReleaseApiAnswer = 'elemental3' | 'absent' | 'unknown';

/**
 * What one GET of the Release collection through Rancher's proxy says: a list answers "the Lifecycle Manager's CRD
 * is there" (also when it holds no Release yet); 404 says the API is not there. Anything else (403, the cluster not
 * answering) says nothing: a 403 is given for a resource that does not exist as well.
 */
export function releaseApiAnswer(status: number, body?: any): ReleaseApiAnswer {
  if (status >= 200 && status < 300 && body && Array.isArray(body.items)) {
    return 'elemental3';
  }

  return status === 404 ? 'absent' : 'unknown';
}

export type ImportedState = 'ready' | 'provisioning' | 'unreachable';

/** The state of an imported cluster as Rancher reports it (its Ready condition). */
export function importedState(mgmt: any): ImportedState {
  const ready = (mgmt?.status?.conditions || []).find((c: any) => c?.type === 'Ready');

  if (ready?.status === 'True') {
    return 'ready';
  }

  return ready?.status === 'False' ? 'unreachable' : 'provisioning';
}

export interface ImportedRow {
  key: string;
  id: string;
  name: string;
  state: ImportedState;
  /** Kubernetes as Rancher reports it for the cluster */
  version: string;
  /** Release the Lifecycle Manager reports as applied; '' while it has none */
  release: string;
}

/**
 * The rows of imported Elemental 3 clusters: the candidates whose Release API answered. `answers` holds, per Rancher
 * cluster id, what the API said and the first Release (or null).
 */
export function importedRows(mgmtClusters: any[], answers: Record<string, { answer: ReleaseApiAnswer; release: any }>): ImportedRow[] {
  return (mgmtClusters || []).filter((m) => importCandidate(m) && answers?.[m.id]?.answer === 'elemental3').map((m) => ({
    key:     `${ IMPORTED_NS }/${ m.id }`,
    id:      `${ m.id }`,
    name:    `${ m.spec?.displayName || m.id }`,
    state:   importedState(m),
    version: `${ m.status?.version?.gitVersion || '' }`,
    release: appliedVersion(answers[m.id].release) || '',
  })).sort((a, b) => a.name.localeCompare(b.name));
}

export type ImportedPageState = 'notFound' | 'notReady' | 'checking' | 'notElemental3' | 'denied' | 'noRelease' | 'release';

/**
 * What the page of an imported cluster can show, in order: Rancher's object is not visible; Rancher does not reach the
 * cluster; not known yet; the cluster has no Release API (not an Elemental 3 cluster, or the Lifecycle Manager is
 * not installed); the account may not read Releases; the Lifecycle Manager has no Release yet; a Release.
 */
export function importedPageState(f: { rancherCluster: any; rancherReady: boolean; releaseApi: boolean | undefined; releaseDenied: string; release: any }): ImportedPageState {
  if (!f.rancherCluster) {
    return 'notFound';
  }
  if (!f.rancherReady) {
    return 'notReady';
  }
  if (f.releaseDenied) {
    return 'denied';
  }
  if (f.releaseApi === false) {
    return 'notElemental3';
  }
  if (f.releaseApi === undefined) {
    return 'checking';
  }

  return f.release ? 'release' : 'noRelease';
}

/** The parts of the cluster page an imported cluster has. Everything that needs Cluster API objects is left out. */
export interface ImportedSections {
  release: boolean;
  components: boolean;
  /** Provisioning steps, machine pools, scale, replace, resize, health checks */
  pools: boolean;
  progress: boolean;
  snapshots: boolean;
  conditions: boolean;
  events: boolean;
  rotate: boolean;
  delete: boolean;
  credential: boolean;
  replaceUpgrade: boolean;
  nodeImage: boolean;
}

export function sectionsFor(imported: boolean): ImportedSections {
  return {
    release:        true,
    components:     true,
    pools:          !imported,
    progress:       !imported,
    snapshots:      !imported,
    conditions:     !imported,
    events:         !imported,
    rotate:         !imported,
    delete:         !imported,
    credential:     !imported,
    replaceUpgrade: !imported,
    nodeImage:      !imported,
  };
}

/**
 * Without a Release the page cannot read which release the nodes were installed from (the release marker on each node
 * is read by the Lifecycle Manager's node probe, inside the cluster). As a hint: the catalog releases whose Kubernetes
 * version is the one every node runs, newest first. Empty when the nodes run more than one version or none is known.
 */
export function installedCandidates(known: { version: string; registry: string; kubernetes?: string; withdrawn?: boolean }[], kubelets: string[]): string[] {
  const versions = [...new Set((kubelets || []).filter((k) => !!k))];

  if (versions.length !== 1) {
    return [];
  }
  const out = [...new Set((known || []).filter((k) => !!k.kubernetes && k.kubernetes === versions[0]).map((k) => k.version))];

  return out.sort((a, b) => {
    const cmp = compareVersions(b, a);

    return Number.isNaN(cmp) ? a.localeCompare(b) : cmp;
  });
}
