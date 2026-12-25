/**
 * C58: L51's defects of the list page and the Chart values tab (E1-E3), and the nodes that fell back from the trial
 * boot of their new operating system (Lifecycle Manager 0.3.1-e3p.23, status.trialFallbacks).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { steveCollectionPath, steveItems, steveType } from '../steve';
import { API } from '../objects';
import { trialFallbacks } from '../release';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const l10n: any = (yaml.load(read('l10n', 'en-us.yaml')) as any).elemental3;
const get = (k: string) => k.split('.').slice(1).reduce((o: any, p) => (o && typeof o === 'object' ? o[p] : undefined), l10n);

function vueFiles(dir: string): string[] {
  return fs.readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);

    if (fs.statSync(p).isDirectory()) {
      return f === '__tests__' || f === 'node_modules' ? [] : vueFiles(p);
    }

    return p.endsWith('.vue') ? [p] : [];
  });
}

describe('E1: no literal &quot; in texts shown as plain text, on every page and component', () => {
  it('every {{ t(...) }} whose text has a quote, an ampersand or an angle bracket is taken raw', () => {
    const escaped: string[] = [];

    for (const file of vueFiles(root)) {
      const source = fs.readFileSync(file, 'utf8');
      const template = source.slice(source.indexOf('<template'));

      for (const m of template.matchAll(/\{\{\s*t\('([^']+)'(\s*,[^)]*)?\)\s*\}\}/g)) {
        const v = get(m[1]);

        if (typeof v === 'string' && /["'&<>]/.test(v) && !/,\s*true\s*$/.test(m[2] || '')) {
          escaped.push(`${ path.relative(root, file) }: ${ m[1] }`);
        }
      }
    }
    expect(escaped).toEqual([]);
  });

  it('the list description, which names "Import Existing", is one of them', () => {
    expect(get('elemental3.list.description')).toContain('"Import Existing"');
    expect(read('pages', 'ClusterList.vue')).toContain("{{ t('elemental3.list.description', {}, true) }}");
  });
});

describe('E2: the list asks Rancher once for the clusters a user may list, not each namespace', () => {
  const list = read('pages', 'ClusterList.vue');

  it('names the kind as Rancher does', () => {
    expect(steveType(API.cluster)).toBe('cluster.x-k8s.io.cluster');
    expect(steveType({
      group: '', version: 'v1', resource: 'secrets', kind: 'Secret'
    })).toBe('secret');
    expect(steveCollectionPath(API.cluster)).toBe('/v1/cluster.x-k8s.io.cluster?exclude=metadata.managedFields');
  });

  it('takes the objects of a collection answer and refuses anything else', () => {
    const c = { metadata: { name: 'c1', namespace: 'tenant-a' }, spec: { controlPlaneRef: { kind: 'RKE2ControlPlane', name: 'c1' } } };

    expect(steveItems({
      type: 'collection',
      data: [{
        id: 'tenant-a/c1', type: 'cluster.x-k8s.io.cluster', ...c
      }, { id: 'x' }]
    })).toEqual([
      {
        id: 'tenant-a/c1', type: 'cluster.x-k8s.io.cluster', ...c
      }
    ]);
    expect(steveItems({ type: 'collection', data: [] })).toEqual([]);
    expect(steveItems({ items: [c] })).toBeNull();
    expect(steveItems(undefined)).toBeNull();
  });

  it('lists through Rancher first, and goes namespace by namespace only when Rancher does not answer', () => {
    const load = list.slice(list.indexOf('async load()'), list.indexOf('async loadImported()'));

    expect(load.indexOf('this.listSteve(API.cluster)')).toBeGreaterThan(-1);
    expect(load.indexOf('this.listSteve(API.cluster)')).toBeLessThan(load.indexOf("findAll', { type: NAMESPACE }"));
    expect(load).toMatch(/if \(steve\) \{[\s\S]*?clusters = steve;[\s\S]*?namespaces = \[\];[\s\S]*?\} else \{/);
    // The other kinds are read in the namespaces of the clusters found, so no namespace without a cluster is asked
    expect(load).toContain('const scopeNs = namespaces ? [...new Set(clusters.map((c) => c.metadata.namespace))] : null;');
    expect(list).toMatch(/async listSteve\(api\) \{[\s\S]*?requestOptions\('get', steveCollectionPath\(api\)\)[\s\S]*?return steveItems\(answer\);[\s\S]*?catch \(e\) \{\s*return null;/);
  });
});

describe('E3: the Chart values tab of a cluster Rancher has imported but does not reach now', () => {
  const page = read('pages', 'ClusterDetail.vue');

  it('says Rancher does not reach the cluster, not that it has not imported it', () => {
    expect(page).toContain(':label="t(componentsAwayKey)"');
    expect(page).toMatch(/componentsAwayKey\(\) \{\s*return this\.imported \|\| this\.rancherCluster \? 'elemental3\.components\.notReachable' : 'elemental3\.components\.notImported';/);
    expect(l10n.components.notReachable).toContain('Rancher does not reach its API now');
    expect(l10n.components.notReachable).not.toContain('has imported');
  });
});

describe('C58: a node that fell back from its trial boot is shown with its phase', () => {
  const release = (status: any) => ({
    metadata: { name: 'r', generation: 2 },
    spec:     { version: '1.37.2-42.1-e3p.8' },
    status:   { observedGeneration: 2, ...status }
  });
  const message = 'ELEMENTAL-TRIAL-FALLBACK: node w1 fell back from the trial boot of OS image reg/os:2 (snapshot 3) to snapshot 2 in phase OS: x';

  it('reads status.trialFallbacks, without the marker of the message', () => {
    expect(trialFallbacks(release({
      trialFallbacks: [{
        node: 'w1', phase: 'OS', plan: 'elemental-os-worker-16-1', message, at: '2026-12-26T01:16:00Z'
      }, { phase: 'OS' }]
    }))).toEqual([{
      node: 'w1', phase: 'OS', plan: 'elemental-os-worker-16-1', message: message.replace('ELEMENTAL-TRIAL-FALLBACK: ', ''), at: '2026-12-26T01:16:00Z'
    }]);
  });

  it('shows nothing for a Release without them, or whose status is of another generation', () => {
    expect(trialFallbacks(release({}))).toEqual([]);
    expect(trialFallbacks({ ...release({ trialFallbacks: [{ node: 'w1' }] }), status: { observedGeneration: 1, trialFallbacks: [{ node: 'w1' }] } })).toEqual([]);
  });

  it('names node and phase on the cluster page', () => {
    const page = read('pages', 'ClusterDetail.vue');

    expect(page).toContain('data-testid="elemental3-trial-fallbacks"');
    expect(page).toContain(':data-phase="f.phase"');
    expect(page).toContain("t('elemental3.trialFallback.node', { node: f.node, phase: f.phase || '?', time: short(f.at) }, true)");
    expect(l10n.trialFallback.node).toContain('node {node}, phase {phase}');
    expect(l10n.trialFallback.title).toContain('the upgrade stops here');
  });
});
