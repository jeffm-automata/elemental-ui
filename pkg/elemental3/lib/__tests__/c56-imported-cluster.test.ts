/**
 * C56: an Elemental 3 cluster that Rancher did not create (imported with "Import Existing"; J-MIGRATE-05), and the
 * two text defects L50 found (finding 7).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  IMPORTED_NS, OWNER_LABEL, OWNER_NS_LABEL, importCandidate, importedPageState, importedRows, importedState, installedCandidates, isCapiOwned,
  releaseApiAnswer, sectionsFor
} from '../imported';

const ready = (status = 'True') => ({ conditions: [{ type: 'Ready', status }] });
const mgmt = (id: string, extra: any = {}) => ({
  id,
  metadata: { name: id, labels: extra.labels || {} },
  spec:     { displayName: extra.displayName || id },
  status:   {
    ...ready(extra.ready || 'True'), provider: extra.provider || 'rke2', version: { gitVersion: 'v1.37.2+rke2r1' }
  }
});
const turtles = mgmt('c-turtles', { labels: { [OWNER_LABEL]: 'e3p-c1', [OWNER_NS_LABEL]: 'ns1' } });
const handMade = mgmt('c-m-hand', { displayName: 'hand-made' });
const plain = mgmt('c-m-plain', { displayName: 'not-elemental' });
const release = (version: string) => ({
  metadata: {
    name: 'r', namespace: 'elemental-system', generation: 1
  },
  spec:   { version, registry: 'reg.example/e3p/rke2-manifest' },
  status: {
    version,
    observedGeneration: 1,
    conditions:         [{
      type: 'Applied', status: 'True', reason: 'Succeeded'
    }]
  },
});

describe('which Rancher clusters may be imported Elemental 3 clusters', () => {
  it('leaves out local, Harvester, clusters Turtles made for Cluster API objects, and clusters being deleted', () => {
    expect(isCapiOwned(turtles)).toBe(true);
    expect(isCapiOwned(handMade)).toBe(false);
    expect(importCandidate(handMade)).toBe(true);
    expect(importCandidate(turtles)).toBe(false);
    expect(importCandidate(mgmt('local'))).toBe(false);
    expect(importCandidate(mgmt('c-hv', { provider: 'harvester' }))).toBe(false);
    expect(importCandidate({ ...handMade, metadata: { ...handMade.metadata, deletionTimestamp: '2026-12-25T00:00:00Z' } })).toBe(false);
    expect(importCandidate({})).toBe(false);
    // Only one of the two owner labels is not Turtles' pair
    expect(isCapiOwned(mgmt('c-x', { labels: { [OWNER_LABEL]: 'a' } }))).toBe(false);
  });

  it('is an Elemental 3 cluster when its Release collection answers, also empty; 404 says not; 403 and errors say nothing', () => {
    expect(releaseApiAnswer(200, { items: [] })).toBe('elemental3');
    expect(releaseApiAnswer(200, { items: [release('1.37.2-42.1-e3p.6')] })).toBe('elemental3');
    expect(releaseApiAnswer(404)).toBe('absent');
    expect(releaseApiAnswer(403)).toBe('unknown');
    expect(releaseApiAnswer(503)).toBe('unknown');
    expect(releaseApiAnswer(0)).toBe('unknown');
    expect(releaseApiAnswer(200, { kind: 'Status' })).toBe('unknown');
  });

  it('takes the state from Rancher\'s Ready condition', () => {
    expect(importedState(handMade)).toBe('ready');
    expect(importedState(mgmt('c', { ready: 'False' }))).toBe('unreachable');
    expect(importedState({ status: {} })).toBe('provisioning');
  });

  it('lists only candidates whose Release API answered, with Rancher\'s name, Kubernetes and the applied release, and routes by Rancher id', () => {
    const rows = importedRows([turtles, handMade, plain, mgmt('local')], {
      'c-m-hand':  { answer: 'elemental3', release: release('1.37.2-42.1-e3p.6') },
      'c-m-plain': { answer: 'absent', release: null },
      'c-turtles': { answer: 'elemental3', release: null },
      local:       { answer: 'elemental3', release: null },
    });

    expect(rows).toEqual([{
      key: `${ IMPORTED_NS }/c-m-hand`, id: 'c-m-hand', name: 'hand-made', state: 'ready', version: 'v1.37.2+rke2r1', release: '1.37.2-42.1-e3p.6'
    }]);
    // No Release yet: listed, release empty
    expect(importedRows([handMade], { 'c-m-hand': { answer: 'elemental3', release: null } })[0].release).toBe('');
    expect(importedRows([handMade], {})).toEqual([]);
    expect(IMPORTED_NS.startsWith('_')).toBe(true); // never a Kubernetes namespace
  });
});

describe('the page of an imported cluster', () => {
  const f = (o: any) => ({
    rancherCluster: handMade, rancherReady: true, releaseApi: true, releaseDenied: '', release: null, ...o
  });

  it('says what it can show, in order', () => {
    expect(importedPageState(f({ rancherCluster: null }))).toBe('notFound');
    expect(importedPageState(f({ rancherReady: false }))).toBe('notReady');
    expect(importedPageState(f({ releaseDenied: 'list releases.lifecycle.suse.com' }))).toBe('denied');
    expect(importedPageState(f({ releaseApi: false }))).toBe('notElemental3');
    expect(importedPageState(f({ releaseApi: undefined }))).toBe('checking');
    expect(importedPageState(f({}))).toBe('noRelease');
    expect(importedPageState(f({ release: release('1.37.2-42.1-e3p.6') }))).toBe('release');
  });

  it('has the release, the upgrade and the charts; nothing that needs Cluster API objects', () => {
    const s = sectionsFor(true);

    expect(s.release && s.components).toBe(true);
    expect([s.pools, s.progress, s.snapshots, s.conditions, s.events, s.rotate, s.delete, s.credential, s.replaceUpgrade, s.nodeImage].some((x) => x)).toBe(false);
    expect(Object.values(sectionsFor(false)).every((x) => x)).toBe(true);
  });

  it('without a Release: hints at catalog releases of the Kubernetes version every node runs, newest first; none when the nodes differ', () => {
    const known = [
      {
        version: '1.37.2-42.1-e3p.6', registry: 'r', kubernetes: 'v1.37.2+rke2r1'
      },
      {
        version: '1.37.2-42.1-e3p.7', registry: 'r', kubernetes: 'v1.37.2+rke2r1'
      },
      {
        version: '1.37.1-17.1-t33', registry: 'r', kubernetes: 'v1.37.1+rke2r1'
      },
      {
        version: '1.37.2-42.1-e3p.7', registry: 'other', kubernetes: 'v1.37.2+rke2r1'
      },
      { version: '1.37.2-42.1-x', registry: 'r' },
    ];

    expect(installedCandidates(known, ['v1.37.2+rke2r1', 'v1.37.2+rke2r1'])).toEqual(['1.37.2-42.1-e3p.7', '1.37.2-42.1-e3p.6']);
    expect(installedCandidates(known, ['v1.37.2+rke2r1', 'v1.37.1+rke2r1'])).toEqual([]);
    expect(installedCandidates(known, [])).toEqual([]);
    expect(installedCandidates([], ['v1.37.2+rke2r1'])).toEqual([]);
  });
});

describe('page bindings', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterDetail.vue'), 'utf8');
  const list = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterList.vue'), 'utf8');
  const l10n: any = (yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'l10n', 'en-us.yaml'), 'utf8')) as any).elemental3;
  const script = page.slice(0, page.indexOf('<template>', page.indexOf('</script>')));
  const template = page.slice(page.indexOf('</script>'));

  it('the detail page finds an imported cluster by Rancher id and reads nothing on the management cluster for it', () => {
    expect(script).toMatch(/if \(this\.imported\) \{\s*return \(this\.mgmtClusters \|\| \[\]\)\.find\(\(c\) => c\.id === this\.name\)/);
    expect(script).toMatch(/async load\(\) \{\s*if \(this\.imported\) \{\s*await this\.loadImported\(\);\s*return;/);
    const loadImported = script.slice(script.indexOf('async loadImported()'), script.indexOf('async loadCredential()'));

    expect(loadImported).toContain('this.loadWorkload()');
    expect(loadImported).not.toMatch(/this\.mgmt\(/);
    // No snapshot reads (which can write the snapshot record on the Cluster object) and no Harvester image reads
    // eslint-disable-next-line no-template-curly-in-string, quotes
    expect(script).toContain("if (!this.imported && (Date.now() - this.snapshotsRead");
    expect(script).toMatch(/async loadNodeImages\(again = false\) \{[^}]*if \(this\.imported\) \{\s*return;/);
  });

  it('the upgrade of an imported cluster is the same code path: one Release through Rancher\'s cluster proxy', () => {
    // eslint-disable-next-line no-template-curly-in-string, quotes
    expect(script).toContain("return this.request(method, `/k8s/clusters/${ this.rancherCluster.id }${ path }`, data, contentType);");
    const write = script.slice(script.indexOf('writeRelease(dryRun) {'), script.indexOf('async dryRunRelease()'));

    expect(write).not.toContain('imported');
    expect(script.slice(script.indexOf('async startUpgrade()'), script.indexOf('async recordInstalled()'))).not.toContain('imported');
  });

  it('the template hides what needs Cluster API objects and says so', () => {
    expect(template).toContain('<template v-if="cluster || (imported && rancherCluster)">');
    expect(template).toContain('data-testid="elemental3-imported-note"');
    expect(template).toContain('data-testid="elemental3-imported-no-release"');
    expect(template).toContain('data-testid="elemental3-imported-not-elemental3"');
    for (const tab of ['pools', 'snapshots', 'conditions', 'events']) {
      expect(template).toContain(`<Tab\n          v-if="sections.${ tab }"\n          name="${ tab }"`);
    }
    expect(template).toContain('<Tab\n          name="components"');
    expect(template).toContain(':default-tab="sections.pools ? \'pools\' : \'components\'"');
    expect(template).toContain('v-if="sections.rotate"');
    expect(template).toContain('v-if="sections.delete && !confirmDelete"');
    expect(template).toContain('v-if="sections.nodeImage && (nodeImage.state');
    // The credential, the problems, the rotation form and the provisioning steps sit inside one block for created clusters
    const start = template.indexOf('<template v-if="!imported">');
    const end = template.indexOf('<!-- Elemental release');

    expect(start).toBeGreaterThan(0);
    for (const id of ['elemental3-credential', 'elemental3-detail-problem', 'elemental3-rotate-form', 'elemental3-progress"']) {
      const at = template.indexOf(id);

      expect(at > start && at < end).toBe(true);
    }
  });

  it('the list adds imported clusters found by their Release API, asked through Rancher\'s proxy with GET only', () => {
    expect(list).toContain('this.loadImported();');
    // eslint-disable-next-line no-template-curly-in-string, quotes
    expect(list).toContain("requestOptions('get', `/k8s/clusters/${ m.id }/apis/${ RELEASE_API.group }/${ RELEASE_API.version }/${ RELEASE_API.resource }`)");
    expect(list).toContain('v-for="r in allRows"');
    expect(list).toContain('namespace: IMPORTED_NS, id: r.id');
    // C63: the batch upgrade writes from the list (lib/batch.ts; checked in c63-batch-upgrade.test.ts); the rest stays GET only
    const batchStart = list.indexOf('// ---- C63 (J-UPGRADE-08)');
    const batchEnd = list.indexOf('    stateColor(state)');

    expect(batchStart > 0 && batchEnd > batchStart).toBe(true);
    expect(list.slice(0, batchStart) + list.slice(batchEnd)).not.toMatch(/requestOptions\('(post|patch|put|delete)'/);
  });

  it('every text the imported page uses exists', () => {
    for (const k of ['where', 'badge', 'listNamespace', 'notFound', 'note', 'notReady', 'notElemental3', 'noRelease', 'candidates']) {
      expect(typeof l10n.imported[k]).toBe('string');
      expect(page.includes(`elemental3.imported.${ k }`) || list.includes(`elemental3.imported.${ k }`)).toBe(true);
    }
  });
});

describe('L50 finding 7: the two text defects', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterDetail.vue'), 'utf8');
  const l10n: any = (yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'l10n', 'en-us.yaml'), 'utf8')) as any).elemental3;

  it('every check the Lifecycle Manager makes has a text, and an unknown one shows its own name, not a raw key', () => {
    // api/v1alpha1/release_types.go of the Lifecycle Manager: PreflightCheck* constants (0.3.1-e3p.22)
    for (const name of ['UpgradePath', 'RegistryReachable', 'NodeDiskSpace', 'InstalledRelease']) {
      expect(typeof l10n.clusterPreflight.check[name]).toBe('string');
    }
    expect(page).toContain('<b>{{ checkLabel(c.name) }}</b>');
    expect(page).toMatch(/checkLabel\(name\) \{[\s\S]*?!text\.startsWith\('%'\) \? text : `\$\{ name \}:`/);
  });

  it('texts with quotes shown as plain text are taken raw, so Vue escapes them once (no &quot; on the page)', () => {
    const template = page.slice(page.indexOf('</script>'));
    // Texts with " or ' that the template interpolates with {{ }}: each must pass raw = true
    const keys = [...template.matchAll(/\{\{\s*t\('([^']+)'(\s*,[^)]*)?\)\s*\}\}/g)];
    const get = (k: string) => k.split('.').slice(1).reduce((o: any, p) => (o && typeof o === 'object' ? o[p] : undefined), l10n);
    const escaped = keys.filter((m) => {
      const v = get(m[1]);

      return typeof v === 'string' && /["'&<>]/.test(v) && !/,\s*true\s*$/.test(m[2] || '');
    }).map((m) => m[1]);

    expect(escaped).toEqual([]);
    expect(page).toContain("{{ t('elemental3.rollout.note', {}, true) }}");
    expect(page).toContain("{{ t('elemental3.failure.note', {}, true) }}");
  });
});
