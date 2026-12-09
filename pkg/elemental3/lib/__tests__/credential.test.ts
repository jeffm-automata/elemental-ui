import {
  credentialState, identityToken, recordTokenPatch, recordedToken, renewedIdentity
} from '../credential';
import { IDENTITY_TOKEN_ANNOTATION } from '../objects';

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

  it('records the new token by name on the HarvesterCluster; the patch carries nothing of its secret part', () => {
    const patch = recordTokenPatch(KUBECONFIG);

    expect(patch).toStrictEqual({ metadata: { annotations: { [IDENTITY_TOKEN_ANNOTATION]: 'kubeconfig-u-abcde12345' } } });
    expect(JSON.stringify(patch)).not.toContain('not-a-real-token-value');
  });
});
