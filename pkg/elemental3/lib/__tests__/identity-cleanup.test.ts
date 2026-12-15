import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { KUBECONFIG_COLLECTION, identityCleanup, recordedIdentity } from '../credential';
import { IDENTITY_EXPIRES_ANNOTATION, IDENTITY_KUBECONFIG_ANNOTATION, IDENTITY_TOKEN_ANNOTATION } from '../objects';
import { TOKEN_ENDING, deleteCalls } from '../request';

// 0.7.18 (lab run L14): the identity the create form makes for a cluster outlived the cluster's delete for 30 days.
// Invented objects in the shape of what L14 saw: Kubeconfig kubeconfig-ab12c for Harvester c-kwbv5, token ext/token-xy34z.
const RECORDED = {
  kubeconfig: 'kubeconfig-ab12c', token: 'ext/token-xy34z', harvesterClusterId: 'c-kwbv5'
};
const CURRENT = {
  metadata: { name: 'kubeconfig-ab12c', creationTimestamp: '2026-12-15T22:41:10Z' },
  spec:     { clusters: ['c-kwbv5'], ttl: 2592000 },
  status:   { tokens: ['token-xy34z'] },
};

describe('identity cleanup after a delete (0.7.18)', () => {
  it('deletes the one Kubeconfig object the cluster recorded, when Rancher shows it as the form made it', () => {
    expect(identityCleanup(RECORDED, CURRENT)).toStrictEqual({ url: `${ KUBECONFIG_COLLECTION }/kubeconfig-ab12c`, name: 'kubeconfig-ab12c' });
    expect(identityCleanup(RECORDED, CURRENT)).toStrictEqual({ url: '/v1/ext.cattle.io.kubeconfigs/kubeconfig-ab12c', name: 'kubeconfig-ab12c' });
    // a v3-style token name, and Rancher not listing the tokens: the cluster check alone decides
    expect(identityCleanup({ ...RECORDED, token: 'token-xy34z' }, CURRENT)).toHaveProperty('url');
    expect(identityCleanup(RECORDED, { ...CURRENT, status: {} })).toHaveProperty('url');
    expect(identityCleanup({ ...RECORDED, token: '' }, CURRENT)).toHaveProperty('url');
  });

  it('deletes nothing when the cluster recorded no Kubeconfig, a name that is not one, or no Harvester', () => {
    expect(identityCleanup(null, CURRENT)).toStrictEqual({ skip: 'notRecorded', name: '' });
    expect(identityCleanup({ ...RECORDED, kubeconfig: '' }, CURRENT)).toMatchObject({ skip: 'notRecorded' });
    expect(identityCleanup({ ...RECORDED, harvesterClusterId: '' }, CURRENT)).toMatchObject({ skip: 'notRecorded' });
    for (const name of ['token-xy34z', 'ext/token-xy34z', 'kubeconfig-ab12c/../../../v1/logout', '../v3/tokens/token-sjwc8', 'kubeconfig-', 'Kubeconfig-ab12c', 'kubeconfig-ab 12c', 'session-abc12']) {
      expect(identityCleanup({ ...RECORDED, kubeconfig: name }, { ...CURRENT, metadata: { name } })).toMatchObject({ skip: 'notRecorded' });
    }
  });

  it('deletes nothing that is already gone or not readable', () => {
    expect(identityCleanup(RECORDED, null)).toStrictEqual({ skip: 'gone', name: 'kubeconfig-ab12c' });
    expect(identityCleanup(RECORDED, undefined)).toMatchObject({ skip: 'gone' });
  });

  it('deletes nothing that is not the form\'s identity of this cluster: another name, other or more clusters, another token', () => {
    expect(identityCleanup(RECORDED, { ...CURRENT, metadata: { name: 'kubeconfig-other' } })).toMatchObject({ skip: 'notTheFormsIdentity' });
    expect(identityCleanup(RECORDED, { ...CURRENT, spec: { clusters: ['c-other'] } })).toMatchObject({ skip: 'notTheFormsIdentity' });
    expect(identityCleanup(RECORDED, { ...CURRENT, spec: { clusters: ['c-kwbv5', 'c-other2'] } })).toMatchObject({ skip: 'notTheFormsIdentity' });
    expect(identityCleanup(RECORDED, { ...CURRENT, spec: { clusters: [] } })).toMatchObject({ skip: 'notTheFormsIdentity' });
    expect(identityCleanup(RECORDED, { ...CURRENT, spec: {} })).toMatchObject({ skip: 'notTheFormsIdentity' });
    expect(identityCleanup(RECORDED, { ...CURRENT, status: { tokens: ['token-other'] } })).toMatchObject({ skip: 'notTheFormsIdentity' });
  });

  it('the only url it ever builds is one Kubeconfig object: never a token, a Secret or the logout', () => {
    const out: any = identityCleanup(RECORDED, CURRENT);

    expect(out.url).not.toMatch(/\/logout|\/v3\/tokens|ext\.cattle\.io\.tokens|secrets/);
    expect(out.url.split('/')).toHaveLength(4);
  });

  it('reads what it needs from the annotations the form writes, before the delete', () => {
    const infra = {
      metadata: {
        annotations: {
          [IDENTITY_TOKEN_ANNOTATION]: 'ext/token-xy34z', [IDENTITY_KUBECONFIG_ANNOTATION]: 'kubeconfig-ab12c', [IDENTITY_EXPIRES_ANNOTATION]: '2027-01-14T22:41:10Z'
        }
      }
    };
    const id = recordedIdentity(infra);

    expect(identityCleanup({
      kubeconfig: id.kubeconfig, token: id.token?.name || '', harvesterClusterId: 'c-kwbv5'
    }, CURRENT)).toHaveProperty('url');
  });

  it('the Delete itself is unchanged: it still touches no Rancher token or Kubeconfig object, whatever the annotations say', () => {
    const calls = deleteCalls({
      clusterPath: '/k8s/clusters/local/apis/cluster.x-k8s.io/v1beta2/namespaces/ns/clusters/c1', cloudProvider: true, harvesterClusterId: 'c-kwbv5', vmNamespace: 'agents', clusterName: 'c1'
    });

    expect(calls.map((c) => c.what)).toStrictEqual(['cluster', 'cloudAccount']);
    calls.forEach((c) => expect(c.url).not.toMatch(TOKEN_ENDING));
  });
});

describe('the cluster page deletes the identity only once the cluster is gone (0.7.18)', () => {
  const page: string = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterDetail.vue'), 'utf8');
  const l10n: any = (yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'l10n', 'en-us.yaml'), 'utf8')) as any).elemental3.detail;
  const method = (name: string) => {
    const start = page.indexOf(`    async ${ name }(`);

    return page.slice(start, page.indexOf('\n    },\n', start));
  };

  it('the delete records the identity after its calls and does not delete it; load() deletes it on the 404 of the Cluster', () => {
    const del = method('deleteCluster');
    const load = method('load');

    expect(del.indexOf('recordedIdentity(this.classMade ? this.cluster : this.infra)')).toBeGreaterThan(-1);
    expect(del.indexOf('recordedIdentity(')).toBeLessThan(del.indexOf('deleteCalls({'));
    expect(del.indexOf('this.identityPending = identity;')).toBeGreaterThan(del.indexOf("calls.filter((x) => x.what !== 'service')"));
    expect(del).not.toContain('removeIdentity');
    expect(del).not.toContain('KUBECONFIG_COLLECTION');
    expect(load).toMatch(/httpStatus\(e\) === 404\) \{\n\s+this.notFound = true;\n\s+this.cluster = null;\n\s+if \(this.identityPending\) \{\n\s+await this.removeIdentity\(\);/);
    expect(page.split('this.removeIdentity()').length - 1).toBe(1);
  });

  it('removeIdentity runs once, reads the object back, and deletes only what identityCleanup returned', () => {
    const rm = method('removeIdentity');

    expect(rm.indexOf('this.identityPending = null;')).toBeLessThan(rm.indexOf("this.request('get'"));
    // the name is checked before anything is read
    expect(rm.indexOf('identityCleanup(id, null)')).toBeLessThan(rm.indexOf("this.request('get'"));
    expect(rm.indexOf("plan.skip !== 'notRecorded'")).toBeLessThan(rm.indexOf("this.request('get'"));
    expect(rm).toContain('identityCleanup(id, current)');
    expect(rm.match(/this\.request\('delete'/g)).toHaveLength(1);
    expect(rm).toContain("this.request('delete', plan.url)");
  });

  it('every text the page shows for it exists', () => {
    ['identityPending', 'identityDeleted', 'identityLeft'].forEach((k) => expect(typeof l10n[k]).toBe('string'));
    ['notRecorded', 'gone', 'notTheFormsIdentity'].forEach((k) => expect(typeof l10n.identitySkip[k]).toBe('string'));
  });
});
