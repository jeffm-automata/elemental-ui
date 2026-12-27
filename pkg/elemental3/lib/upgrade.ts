/**
 * The one write that starts an upgrade of a cluster (C63): the cluster's Release, created or merge-patched in the
 * workload cluster through Rancher's cluster proxy. The cluster page (ClusterDetail.vue, `writeRelease`) and the batch
 * upgrade of the cluster list (lib/batch.ts) both build the request here, so both send the same object.
 */
import { RELEASE_API, ReleaseRef, Rollout, buildRelease } from './release';
import { replaceRelease } from './topology';

export interface ReleaseWrite {
  method: 'patch' | 'post';
  /** Path relative to the workload cluster's API root (`/k8s/clusters/<id>` is put before it by the caller) */
  path: string;
  body: any;
  contentType?: string;
}

export interface ReleaseWriteInput {
  /** Name of the Cluster API cluster: the Release is called `<name>-release` when the cluster has none yet */
  clusterName: string;
  target: ReleaseRef;
  /** The cluster's Release when it has one (only one may exist) */
  existing?: any;
  /** Rollout options; left out, the merge patch keeps the ones the Release has */
  rollout?: Rollout;
  /** Made from a ClusterClass: the strategy is always named (InPlace, or Replace with `replace`) */
  classMade?: boolean;
  replace?: boolean;
  dryRun?: boolean;
}

/** Collection path of the Releases in the namespace of `release` */
export function releaseCollection(release: any): string {
  return `/apis/${ RELEASE_API.group }/${ RELEASE_API.version }/namespaces/${ release.metadata.namespace }/${ RELEASE_API.resource }`;
}

/**
 * The request that writes the upgrade. By replacement the Lifecycle Manager makes no upgrade plans and waits for the
 * nodes. In place on a cluster made from a template the strategy is named again, or the merge patch would leave a
 * Replace of the last upgrade in place.
 */
export function releaseWrite(o: ReleaseWriteInput): ReleaseWrite {
  const built = buildRelease(o.clusterName, o.target, o.existing, o.rollout);
  const obj = o.classMade ? (o.replace ? replaceRelease(built) : { ...built, spec: { ...built.spec, upgradeStrategy: 'InPlace' } }) : built;
  const q = o.dryRun ? '?dryRun=All' : '';

  if (o.existing) {
    return {
      method: 'patch', path: `${ releaseCollection(obj) }/${ obj.metadata.name }${ q }`, body: { spec: obj.spec }, contentType: 'application/merge-patch+json'
    };
  }

  return {
    method: 'post', path: `${ releaseCollection(obj) }${ q }`, body: obj
  };
}
