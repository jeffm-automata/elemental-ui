/**
 * Options for every request this extension sends through Rancher's store.
 *
 * `redirectUnauthorized: false` is the point. Rancher's store answers ANY 401 by logging the user out
 * (shell, plugins/steve/actions.js: "Go to the logout page for 401s, unless redirectUnauthorized specifically
 * disables"), and logging out deletes the token the browser session runs on (POST /v1/logout). This extension
 * asks other clusters through Rancher: the workload cluster while it is being created or deleted, and Harvester.
 * A 401 from one of those says something about that cluster at that moment, not that the user's session with
 * Rancher has ended. On 2026-12-09 a 401 five seconds after a cluster delete was confirmed on its page logged the
 * lab's tenant out, and with it deleted the API key that session was running on.
 *
 * With the flag off the failed request is an error like any other, shown where the page shows errors. A session
 * that has really ended is still noticed by Rancher's own requests.
 */
export function requestOptions(method: string, url: string, data?: any, contentType?: string): any {
  const opt: any = {
    url, method, headers: { 'content-type': contentType || 'application/json' }, redirectUnauthorized: false
  };

  if (data) {
    opt.data = data;
  }

  return opt;
}

export interface DeleteCall {
  method: 'delete';
  url: string;
  /** cluster: the Cluster API object; service: a LoadBalancer Service of the workload cluster; cloudAccount: the service account Harvester made for the cloud provider */
  what: 'cluster' | 'service' | 'cloudAccount';
  /** A call that may fail without failing the delete */
  bestEffort: boolean;
}

/** Rancher endpoints that end a session or delete a token. No call the extension builds may match. */
export const TOKEN_ENDING = /\/logout|\/v3\/tokens|ext\.cattle\.io\.tokens?|ext\.cattle\.io\.kubeconfigs?/i;

/**
 * Every write the cluster page makes when its Delete is confirmed, in order. A function of its own so that it can
 * be read and tested: the delete of a cluster never touches a Rancher token, whatever the cluster's objects say
 * about its credential (the annotations that name the identity's token or kubeconfig are not even looked at).
 *
 *  1. LoadBalancer Services of the workload cluster (only with Harvester as the cloud provider): while the cloud
 *     provider still runs it removes the Harvester load balancer of a Service that is deleted. Once the cluster
 *     is gone nobody does (one was left on Harvester in the lab).
 *  2. The Cluster object. Cluster API removes the machines; the Secrets the cluster owns go with it.
 *  3. The service account Harvester made for the cloud provider, as Rancher's own delete does.
 */
export function deleteCalls(c: {
  clusterPath: string;
  cloudProvider: boolean;
  /** Rancher id of the workload cluster; '' when Rancher has not imported it or it cannot be reached */
  workloadClusterId?: string;
  /** Service objects of the workload cluster (any type); the LoadBalancer ones are deleted */
  services?: any[];
  harvesterClusterId?: string;
  vmNamespace?: string;
  clusterName: string;
}): DeleteCall[] {
  const out: DeleteCall[] = [];

  if (c.cloudProvider && c.workloadClusterId) {
    loadBalancerServices(c.services).forEach((s) => out.push({
      method: 'delete', what: 'service', bestEffort: true, url: `/k8s/clusters/${ c.workloadClusterId }/api/v1/namespaces/${ s.namespace }/services/${ s.name }`
    }));
  }
  out.push({
    method: 'delete', what: 'cluster', bestEffort: false, url: c.clusterPath
  });
  if (c.cloudProvider && c.harvesterClusterId && c.vmNamespace) {
    out.push({
      method: 'delete', what: 'cloudAccount', bestEffort: true, url: `/k8s/clusters/${ c.harvesterClusterId }/v1/harvester/serviceaccounts/${ c.vmNamespace }/${ c.clusterName }`
    });
  }
  if (out.some((x) => TOKEN_ENDING.test(x.url))) {
    throw new Error('refusing to build a delete that touches a Rancher token or session');
  }

  return out;
}

/** The Services of type LoadBalancer among Service objects: [{ namespace, name }]. */
export function loadBalancerServices(services: any[] | undefined): { namespace: string; name: string }[] {
  return (services || []).filter((s) => s?.spec?.type === 'LoadBalancer' && s?.metadata?.name && s?.metadata?.namespace)
    .map((s) => ({ namespace: `${ s.metadata.namespace }`, name: `${ s.metadata.name }` }));
}
