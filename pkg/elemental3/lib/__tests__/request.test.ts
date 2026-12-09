import { TOKEN_ENDING, deleteCalls, loadBalancerServices, requestOptions } from '../request';
import { IDENTITY_EXPIRES_ANNOTATION, IDENTITY_KUBECONFIG_ANNOTATION, IDENTITY_TOKEN_ANNOTATION } from '../objects';
import { recordedIdentity } from '../credential';

// 2026-12-09: five seconds after a cluster delete was confirmed on its page, a request answered 401. Rancher's store
// answers any 401 by logging the user out, and the logout deleted the token the session ran on (the lab's tenant key).
describe('requests of the extension never log the user out', () => {
  it('every request tells Rancher not to treat a 401 as the end of the session', () => {
    expect(requestOptions('get', '/k8s/clusters/c-m-abc/api/v1/nodes')).toStrictEqual({
      url: '/k8s/clusters/c-m-abc/api/v1/nodes', method: 'get', headers: { 'content-type': 'application/json' }, redirectUnauthorized: false
    });
    expect(requestOptions('patch', '/x', { a: 1 }, 'application/merge-patch+json')).toStrictEqual({
      url: '/x', method: 'patch', headers: { 'content-type': 'application/merge-patch+json' }, redirectUnauthorized: false, data: { a: 1 }
    });
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      expect(requestOptions(method, '/v3/tokens/whatever').redirectUnauthorized).toBe(false);
    }
  });
});

describe('what the page writes when Delete is confirmed', () => {
  const base = {
    clusterPath: '/k8s/clusters/local/apis/cluster.x-k8s.io/v1beta2/namespaces/tenant-a/clusters/demo', clusterName: 'demo', harvesterClusterId: 'c-kwbv5', vmNamespace: 'agents'
  };
  const services = [
    { metadata: { namespace: 'web', name: 'front' }, spec: { type: 'LoadBalancer' } },
    { metadata: { namespace: 'web', name: 'internal' }, spec: { type: 'ClusterIP' } },
    { metadata: { namespace: 'kube-system', name: 'rke2-ingress' }, spec: { type: 'LoadBalancer' } },
  ];
  const urls = (c: any) => deleteCalls(c).map((x) => `${ x.method } ${ x.url }`);

  it('without the cloud provider: the Cluster and nothing else', () => {
    expect(urls({
      ...base, cloudProvider: false, workloadClusterId: 'c-m-abc', services
    })).toStrictEqual([`delete ${ base.clusterPath }`]);
  });

  it('with the cloud provider: the load balancer Services first, then the Cluster, then the service account Harvester made', () => {
    expect(deleteCalls({
      ...base, cloudProvider: true, workloadClusterId: 'c-m-abc', services
    })).toStrictEqual([
      {
        method: 'delete', what: 'service', bestEffort: true, url: '/k8s/clusters/c-m-abc/api/v1/namespaces/web/services/front'
      },
      {
        method: 'delete', what: 'service', bestEffort: true, url: '/k8s/clusters/c-m-abc/api/v1/namespaces/kube-system/services/rke2-ingress'
      },
      {
        method: 'delete', what: 'cluster', bestEffort: false, url: base.clusterPath
      },
      {
        method: 'delete', what: 'cloudAccount', bestEffort: true, url: '/k8s/clusters/c-kwbv5/v1/harvester/serviceaccounts/agents/demo'
      },
    ]);
  });

  it('a cluster Rancher cannot reach is deleted all the same: no Service calls, the rest as before', () => {
    expect(urls({
      ...base, cloudProvider: true, workloadClusterId: '', services
    })).toStrictEqual([`delete ${ base.clusterPath }`, 'delete /k8s/clusters/c-kwbv5/v1/harvester/serviceaccounts/agents/demo']);
    expect(urls({
      ...base, cloudProvider: true, harvesterClusterId: '', services: undefined
    })).toStrictEqual([`delete ${ base.clusterPath }`]);
  });

  // The cluster's record of its credential plays no part in a delete: with the annotations present, missing, or
  // naming the very token the session runs on, the writes are the same and none touches a token or the session.
  it.each([
    ['present', {
      [IDENTITY_TOKEN_ANNOTATION]: 'kubeconfig-u-abcde12345', [IDENTITY_KUBECONFIG_ANNOTATION]: 'kubeconfig-x7k2p', [IDENTITY_EXPIRES_ANNOTATION]: '2027-01-08T12:37:12Z'
    }],
    ['missing', {}],
    ['naming the token of the session', { [IDENTITY_TOKEN_ANNOTATION]: 'token-sjwc8' }],
    ['naming an ext token of the session', { [IDENTITY_TOKEN_ANNOTATION]: 'ext/session-abc12', [IDENTITY_KUBECONFIG_ANNOTATION]: '../tokens/token-sjwc8' }],
  ])('with the identity annotations %s, a delete never touches a Rancher token, a kubeconfig object or the session', (_what, annotations) => {
    const infra = { metadata: { annotations }, spec: { targetNamespace: 'agents', identitySecret: { name: 'demo-harvester-identity' } } };
    const calls = deleteCalls({
      ...base, cloudProvider: true, workloadClusterId: 'c-m-abc', services, vmNamespace: infra.spec.targetNamespace
    });

    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(c.url).not.toMatch(TOKEN_ENDING);
      expect(c.url).not.toContain('token');
      expect(c.url).not.toContain('logout');
      expect(c.url).not.toContain('secrets');
    }
    // What the annotations are used for is a READ of the expiry, by a path that cannot leave its collection
    const id = recordedIdentity(infra);

    expect(['', '/v3/tokens/kubeconfig-u-abcde12345', '/v3/tokens/token-sjwc8', '/v1/ext.cattle.io.tokens/session-abc12']).toContain(id.tokenPath);
  });

  it('recognises the endpoints that end a session or delete a token, and refuses to build a delete that reaches one', () => {
    for (const url of ['/v1/logout', '/v3/tokens/token-sjwc8', '/v3/tokens?action=logout', '/v1/ext.cattle.io.tokens/x', '/v1/ext.cattle.io.kubeconfigs/kubeconfig-x7k2p']) {
      expect(url).toMatch(TOKEN_ENDING);
    }
    expect(() => deleteCalls({
      ...base, cloudProvider: false, clusterPath: '/v3/tokens/token-sjwc8'
    })).toThrow('refusing');
    expect(() => deleteCalls({
      ...base, cloudProvider: true, vmNamespace: '../../../../v1/logout#', clusterName: 'x'
    })).toThrow('refusing');
  });

  it('only Services of type LoadBalancer count', () => {
    expect(loadBalancerServices(services)).toStrictEqual([{ namespace: 'web', name: 'front' }, { namespace: 'kube-system', name: 'rke2-ingress' }]);
    expect(loadBalancerServices(undefined)).toStrictEqual([]);
    expect(loadBalancerServices([{ spec: { type: 'LoadBalancer' } }])).toStrictEqual([]);
  });
});
