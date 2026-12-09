import { credentialState, identityKubeconfig, identityToken, renewPatch } from '../credential';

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

describe('the credential of the Harvester provider', () => {
  it('reads the token name and the server out of the kubeconfig and keeps nothing of the secret part', () => {
    const t = identityToken(KUBECONFIG);

    expect(t).toStrictEqual({
      name: 'kubeconfig-u-abcde12345', server: 'https://rancher.example/k8s/clusters/c-m-abc12', throughRancher: true
    });
    expect(JSON.stringify(t)).not.toContain('not-a-real-token-value');
  });

  it('finds no Rancher token in a kubeconfig of a service account or with a client certificate', () => {
    expect(identityToken('clusters:\n- cluster:\n    server: https://10.0.0.1:6443\nusers:\n- user:\n    token: eyJhbGciOiJSUzI1NiJ9.e30.x\n')).toStrictEqual({
      name: '', server: 'https://10.0.0.1:6443', throughRancher: false
    });
    expect(identityToken('').name).toBe('');
  });

  it('takes the kubeconfig out of the Secret as the API returns it', () => {
    expect(identityKubeconfig({ data: { kubeconfig: 'QUJD' } }, () => 'ABC')).toBe('ABC');
    expect(identityKubeconfig({ data: {} })).toBe('');
    expect(identityKubeconfig(null)).toBe('');
    expect(identityKubeconfig({ data: { kubeconfig: '%%%' } }, () => {
      throw new Error('bad');
    })).toBe('');
  });

  it.each([
    ['2027-03-09T12:00:00Z', false, 'valid', 90],
    ['2026-12-12T16:12:29Z', false, 'expiring', 3],
    ['2026-12-09T12:00:01Z', false, 'expiring', 0],
    ['2026-12-09T11:59:59Z', false, 'expired', -1],
    ['2027-03-09T12:00:00Z', true, 'expired', 90],
  ])('a token that expires at %s (Rancher says expired: %s) is %s, %s days left', (expiresAt, expired, state, daysLeft) => {
    expect(credentialState(identityToken(KUBECONFIG), { expiresAt, expired }, NOW)).toStrictEqual({
      state, tokenName: 'kubeconfig-u-abcde12345', expiresAt, daysLeft
    });
  });

  it('a token without a lifetime does not expire', () => {
    expect(credentialState(identityToken(KUBECONFIG), { expiresAt: '', expired: false }, NOW).state).toBe('noExpiry');
  });

  it('says why nothing can be said: the Secret cannot be read, it holds no Rancher token, or Rancher does not show the token', () => {
    expect(credentialState(null, null, NOW)).toMatchObject({ state: 'unknown', unknownBecause: 'secret' });
    expect(credentialState(identityToken('users:\n- user:\n    token: abc\n'), null, NOW)).toMatchObject({ state: 'unknown', unknownBecause: 'notRancher' });
    expect(credentialState(identityToken(KUBECONFIG), null, NOW)).toMatchObject({
      state: 'unknown', unknownBecause: 'token', tokenName: 'kubeconfig-u-abcde12345'
    });
  });

  it('renews with one patch of the Secret', () => {
    expect(renewPatch('NEW')).toStrictEqual({ stringData: { kubeconfig: 'NEW' } });
  });
});
