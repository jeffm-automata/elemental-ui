import {
  KUBECONFIG_COLLECTION, credentialState, identityToken, kubeconfigRequest, makeIdentity, recordIdentityPatch, recordedIdentity, recordedToken, renewedIdentity
} from '../credential';
import { IDENTITY_EXPIRES_ANNOTATION, IDENTITY_KUBECONFIG_ANNOTATION, IDENTITY_TOKEN_ANNOTATION } from '../objects';

const KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
- name: "harvester"
  cluster:
    server: "https://rancher.example/k8s/clusters/c-m-abc12"
users:
- name: "harvester"
  user:
    token: "kubeconfig-u-abcde12345:not-a-real-token-value"
`;
const NOW = new Date('2026-12-09T12:00:00Z');
const TOKEN = {
  name: 'kubeconfig-u-abcde12345', server: '', throughRancher: true
};

describe('the credential of the Harvester provider', () => {
  it('reads the token name and the server out of a kubeconfig and keeps nothing of the secret part', () => {
    const t = identityToken(KUBECONFIG);

    expect(t).toStrictEqual({
      name: 'kubeconfig-u-abcde12345', server: 'https://rancher.example/k8s/clusters/c-m-abc12', throughRancher: true
    });
    expect(JSON.stringify(t)).not.toContain('not-a-real-token-value');
  });

  it('finds no Rancher token in a kubeconfig of a service account', () => {
    expect(identityToken('clusters:\n- cluster:\n    server: https://10.0.0.1:6443\nusers:\n- user:\n    token: eyJhbGciOiJSUzI1NiJ9.e30.x\n')).toStrictEqual({
      name: '', server: 'https://10.0.0.1:6443', throughRancher: false
    });
  });

  // Second lab run: a tenant may create and delete Secrets on the management cluster, but not get, list, update or patch them
  it('learns which token the identity holds from the HarvesterCluster, never from the Secret', () => {
    expect(recordedToken({ metadata: { annotations: { [IDENTITY_TOKEN_ANNOTATION]: 'kubeconfig-u-abcde12345' } } })).toStrictEqual(TOKEN);
    expect(recordedToken({ metadata: { annotations: {} } })).toBeNull();
    expect(recordedToken(null)).toBeNull();
  });

  it.each([
    ['2027-03-09T12:00:00Z', false, 'valid', 90],
    ['2026-12-12T16:12:29Z', false, 'expiring', 3],
    ['2026-12-09T12:00:01Z', false, 'expiring', 0],
    ['2026-12-09T11:59:59Z', false, 'expired', -1],
    ['2027-03-09T12:00:00Z', true, 'expired', 90],
  ])('a token that expires at %s (Rancher says expired: %s) is %s, %s days left', (expiresAt, expired, state, daysLeft) => {
    expect(credentialState(TOKEN, { expiresAt, expired }, NOW)).toStrictEqual({
      state, tokenName: 'kubeconfig-u-abcde12345', expiresAt, daysLeft
    });
  });

  it('a token without a lifetime does not expire', () => {
    expect(credentialState(TOKEN, { expiresAt: '', expired: false }, NOW).state).toBe('noExpiry');
  });

  it('says why nothing can be said: the cluster does not name the token, or Rancher does not show it', () => {
    expect(credentialState(null, null, NOW)).toMatchObject({ state: 'unknown', unknownBecause: 'notRecorded' });
    expect(credentialState(TOKEN, null, NOW)).toMatchObject({
      state: 'unknown', unknownBecause: 'token', tokenName: 'kubeconfig-u-abcde12345'
    });
  });

  it('renews by a Secret to CREATE after the old one was deleted: same name, owned by the Cluster, the new kubeconfig', () => {
    const cluster = {
      apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Cluster', metadata: { name: 'demo', uid: 'uid-1' }
    };

    expect(renewedIdentity('demo-harvester-identity', 'tenant-a', KUBECONFIG, cluster, { 'cluster.x-k8s.io/cluster-name': 'demo' })).toStrictEqual({
      apiVersion: 'v1',
      kind:       'Secret',
      metadata:   {
        name:            'demo-harvester-identity',
        namespace:       'tenant-a',
        labels:          { 'cluster.x-k8s.io/cluster-name': 'demo' },
        ownerReferences: [{
          apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Cluster', name: 'demo', uid: 'uid-1'
        }],
      },
      type:       'Opaque',
      stringData: { kubeconfig: KUBECONFIG },
    });
    expect(renewedIdentity('s', 'ns', 'K', null).metadata.ownerReferences).toBeUndefined();
  });

  it('records a renewed identity on the HarvesterCluster: names and a time, nothing of the secret part; what the new one does not give is removed', () => {
    const patch = recordIdentityPatch({
      kubeconfig: KUBECONFIG, name: 'kubeconfig-x7k2p', expiresAt: '2027-01-08T12:37:12Z'
    });

    expect(patch).toStrictEqual({
      metadata: {
        annotations: {
          [IDENTITY_TOKEN_ANNOTATION]: 'kubeconfig-u-abcde12345', [IDENTITY_KUBECONFIG_ANNOTATION]: 'kubeconfig-x7k2p', [IDENTITY_EXPIRES_ANNOTATION]: '2027-01-08T12:37:12Z'
        }
      }
    });
    expect(JSON.stringify(patch)).not.toContain('not-a-real-token-value');
    expect(recordIdentityPatch({
      kubeconfig: 'no token', name: '', expiresAt: ''
    }).metadata.annotations).toStrictEqual({
      [IDENTITY_TOKEN_ANNOTATION]: null, [IDENTITY_KUBECONFIG_ANNOTATION]: null, [IDENTITY_EXPIRES_ANNOTATION]: null
    });
  });

  // First run of 0.7.14 in the lab: the HarvesterCluster of a cluster made by the form had no annotation. Rancher
  // makes kubeconfigs as objects of their own now, and their tokens are spelled ext/<name>:<secret>.
  it('makes the identity as a Rancher Kubeconfig object and takes its name and its expiry from the answer', async() => {
    const sent: any[] = [];
    const post = async(url: string, data: any) => {
      sent.push([url, data]);

      return {
        metadata: { name: 'kubeconfig-x7k2p', creationTimestamp: '2026-12-09T12:37:12Z' }, spec: { clusters: ['c-kwbv5'], ttl: 2592000 }, status: { value: 'users:\n- user:\n    token: ext/kubeconfig-x7k2p-tkn9q:not-a-real-secret\n' }
      };
    };
    const id = await makeIdentity({ id: 'c-kwbv5', generateKubeConfig: () => Promise.reject(new Error('not used')) }, post);

    expect(sent).toStrictEqual([[KUBECONFIG_COLLECTION, kubeconfigRequest('c-kwbv5')]]);
    expect(kubeconfigRequest('c-kwbv5')).toStrictEqual({ type: 'ext.cattle.io.kubeconfig', spec: { clusters: ['c-kwbv5'], includeDefaultEntry: false } });
    expect(id).toStrictEqual({
      kubeconfig: 'users:\n- user:\n    token: ext/kubeconfig-x7k2p-tkn9q:not-a-real-secret\n', name: 'kubeconfig-x7k2p', expiresAt: '2027-01-08T12:37:12Z'
    });
  });

  it('falls back to the own kubeconfig of the cluster where Rancher has no Kubeconfig objects; then only the text is known', async() => {
    const id = await makeIdentity({ id: 'c-kwbv5', generateKubeConfig: () => Promise.resolve(KUBECONFIG) }, () => Promise.reject(new Error('404')));

    expect(id).toStrictEqual({
      kubeconfig: KUBECONFIG, name: '', expiresAt: ''
    });
    await expect(makeIdentity({ id: 'c', generateKubeConfig: () => Promise.resolve('') }, () => Promise.reject(new Error('404')))).rejects.toThrow('empty kubeconfig');
  });

  it('reads the expiry from the cluster itself when it is recorded, and asks Rancher only otherwise; the path it asks is a read of one token', () => {
    const withExpiry = {
      metadata: {
        annotations: {
          [IDENTITY_TOKEN_ANNOTATION]: 'ext/kubeconfig-x7k2p-tkn9q', [IDENTITY_KUBECONFIG_ANNOTATION]: 'kubeconfig-x7k2p', [IDENTITY_EXPIRES_ANNOTATION]: '2027-01-08T12:37:12Z'
        }
      }
    };
    const id = recordedIdentity(withExpiry);

    expect(id).toStrictEqual({
      token: {
        name: 'ext/kubeconfig-x7k2p-tkn9q', server: '', throughRancher: true
      },
      kubeconfig: 'kubeconfig-x7k2p',
      expiresAt:  '2027-01-08T12:37:12Z',
      tokenPath:  '/v1/ext.cattle.io.tokens/kubeconfig-x7k2p-tkn9q'
    });
    expect(credentialState(id.token, { expiresAt: id.expiresAt }, NOW)).toMatchObject({ state: 'valid', daysLeft: 30 });
    expect(recordedIdentity({ metadata: { annotations: { [IDENTITY_TOKEN_ANNOTATION]: 'kubeconfig-u-abcde12345' } } }).tokenPath).toBe('/v3/tokens/kubeconfig-u-abcde12345');
    expect(recordedIdentity({ metadata: { annotations: { [IDENTITY_EXPIRES_ANNOTATION]: 'not a time' } } })).toStrictEqual({
      token: null, kubeconfig: '', expiresAt: '', tokenPath: ''
    });
    // A name that could leave the collection is not asked for at all
    expect(recordedIdentity({ metadata: { annotations: { [IDENTITY_TOKEN_ANNOTATION]: '../v1/logout' } } }).tokenPath).toBe('');
    expect(recordedIdentity({ metadata: { annotations: { [IDENTITY_TOKEN_ANNOTATION]: 'a/b' } } }).tokenPath).toBe('');
    expect(recordedIdentity(null).tokenPath).toBe('');
  });

  it('an expiry recorded on the cluster is enough: no token has to be named', () => {
    expect(credentialState(null, { expiresAt: '2026-12-12T16:12:29Z' }, NOW)).toMatchObject({ state: 'expiring', daysLeft: 3 });
    expect(credentialState(TOKEN, { status: { expiresAt: '2026-12-09T11:59:59Z', expired: true } }, NOW).state).toBe('expired');
  });
});
