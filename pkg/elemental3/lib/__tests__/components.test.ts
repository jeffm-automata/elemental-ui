import {
  RELEASE_NAME_LABEL, UNMANAGED_ANNOTATION, chartKey, componentChange, componentConfigPatch, componentRows, componentsOnly, configureBlock, diffLines, parseValues, sameValues, valuesText
} from '../components';

const helmChart = (name: string, spec: any = {}, meta: any = {}) => ({
  metadata: {
    name, namespace: 'kube-system', labels: { [RELEASE_NAME_LABEL]: 'demo-release' }, ...meta
  },
  spec: {
    chart: name, version: '1.0.0', targetNamespace: name, ...spec
  },
});
const conditions = (c: { [type: string]: [string, string, string?] }) => Object.keys(c).map((type) => ({
  type, status: c[type][0], reason: c[type][1], message: c[type][2] || ''
}));
const release = (spec: any = {}, status: any = {}) => ({
  metadata: {
    name: 'demo-release', namespace: 'elemental-system', generation: 2
  },
  spec: {
    version: '1.37.2-30.1-e3p.8', registry: 'reg/e3p/rke2-manifest', ...spec
  },
  status: {
    version: '1.37.2-30.1-e3p.8', observedGeneration: 2, ...status
  },
});
const applied = conditions({
  LCMUpgraded: ['True', 'Succeeded'], OSUpgraded: ['True', 'Succeeded'], KubernetesUpgraded: ['True', 'Succeeded'], HelmChartsUpgraded: ['True', 'Succeeded'], Applied: ['True', 'Succeeded']
});
const configOnly = (charts: [string, string, string?], appliedCond: [string, string, string?]) => conditions({
  LCMUpgraded: ['True', 'Succeeded'], OSUpgraded: ['True', 'VersionApplied'], KubernetesUpgraded: ['True', 'VersionApplied'], HelmChartsUpgraded: charts, Applied: appliedCond
});

describe('charts of the release', () => {
  it('names a chart by the last part of an OCI reference, else by the chart, else by the object', () => {
    expect(chartKey(helmChart('metallb', { chart: 'oci://registry.suse.com/edge/charts/metallb' }))).toBe('metallb');
    expect(chartKey(helmChart('cert-manager'))).toBe('cert-manager');
    expect(chartKey({ metadata: { name: 'x' }, spec: {} })).toBe('x');
  });

  it('lists the charts the Lifecycle Manager upgrades, with the values in effect and the user\'s own', () => {
    const rows = componentRows([
      helmChart('elemental-lifecycle-manager', { values: { image: { tag: '0.3.1-e3p.5' } } }),
      helmChart('cert-manager', { version: 'v1.20.3', values: { crds: { enabled: true }, replicaCount: 2 } }),
      helmChart('rke2-coredns', {}, { labels: {} }),
      helmChart('system-upgrade-controller', {}, { annotations: { [UNMANAGED_ANNOTATION]: 'true' } }),
    ], release({ componentConfiguration: { helm: [{ chart: 'cert-manager', values: { replicaCount: 2 } }] } }));

    expect(rows.map((r) => r.chart)).toStrictEqual(['cert-manager', 'elemental-lifecycle-manager']);
    expect(rows[0]).toStrictEqual({
      chart: 'cert-manager', name: 'cert-manager', version: 'v1.20.3', namespace: 'cert-manager', lifecycleManager: false, effective: { crds: { enabled: true }, replicaCount: 2 }, custom: { replicaCount: 2 }, secret: ''
    });
    expect(rows[1].lifecycleManager).toBe(true);
    expect(rows[1].custom).toBeNull();
  });

  it('copes with no charts, no Release and an entry that takes its values from a Secret', () => {
    expect(componentRows(null, null)).toStrictEqual([]);
    const rows = componentRows([helmChart('cert-manager')], release({
      componentConfiguration: {
        helm: [{
          chart: 'cert-manager', values: null, valuesFrom: { secretRef: { name: 'cm-values', keys: ['v.yaml'] } }
        }]
      }
    }));

    expect(rows[0].custom).toBeNull();
    expect(rows[0].effective).toBeNull();
    expect(rows[0].secret).toBe('cm-values');
  });
});

describe('values as typed', () => {
  it('takes a YAML mapping', () => {
    expect(parseValues('replicaCount: 2\nglobal:\n  logLevel: 3\n')).toStrictEqual({
      values: { replicaCount: 2, global: { logLevel: 3 } }, error: '', detail: ''
    });
  });

  it('takes empty text, comments only and an empty mapping as no own values', () => {
    expect(parseValues('').values).toBeNull();
    expect(parseValues('# nothing\n')).toStrictEqual({
      values: null, error: '', detail: ''
    });
    expect(parseValues('{}')).toStrictEqual({
      values: null, error: '', detail: ''
    });
  });

  it('refuses what is not YAML, with the line', () => {
    const p = parseValues('a: 1\nb: [1, 2\nc: 3\n');

    expect(p.error).toBe('yaml');
    expect(p.values).toBeNull();
    expect(p.detail).toMatch(/line \d/);
  });

  it('refuses YAML that is not a mapping, and tags that build something else than data', () => {
    expect(parseValues('- a\n- b\n').error).toBe('notMap');
    expect(parseValues('just text').error).toBe('notMap');
    expect(parseValues('42').error).toBe('notMap');
    expect(parseValues('a: !!js/function "function () {}"').error).toBe('yaml');
  });

  it('refuses a text that is too large', () => {
    expect(parseValues(`a: ${ 'x'.repeat(100001) }`).error).toBe('tooLarge');
  });

  it('writes values with sorted keys, and nothing for none', () => {
    expect(valuesText({ b: 1, a: { d: [2, 1], c: 'x' } })).toBe('a:\n  c: x\n  d:\n    - 2\n    - 1\nb: 1\n');
    expect(valuesText(null)).toBe('');
    expect(valuesText({})).toBe('');
  });

  it('compares values whatever the order of their keys, and not the order of lists', () => {
    expect(sameValues({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(sameValues({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameValues(null, {})).toBe(true);
    expect(sameValues({ a: 1 }, { a: '1' })).toBe(false);
  });
});

describe('difference shown before a change is applied', () => {
  it('marks removed and added lines and keeps the others', () => {
    expect(diffLines('a: 1\nb: 2\nc: 3\n', 'a: 1\nb: 5\nc: 3\nd: 4\n').map((l) => `${ l.op }${ l.text }`)).toStrictEqual([' a: 1', '-b: 2', '+b: 5', ' c: 3', '+d: 4']);
  });

  it('shows a first value as added and a removed one as removed', () => {
    expect(diffLines('', 'a: 1\n')).toStrictEqual([{ op: '+', text: 'a: 1' }]);
    expect(diffLines('a: 1\n', '')).toStrictEqual([{ op: '-', text: 'a: 1' }]);
    expect(diffLines('', '')).toStrictEqual([]);
  });
});

describe('the patch of the Release', () => {
  it('adds the first entry and changes nothing else of the spec', () => {
    expect(componentConfigPatch(release(), 'cert-manager', { replicaCount: 2 })).toStrictEqual({ spec: { componentConfiguration: { helm: [{ chart: 'cert-manager', values: { replicaCount: 2 } }] } } });
  });

  it('replaces the values of one chart and keeps the entries of the others, with their Secret and priority', () => {
    const r = release({
      componentConfiguration: {
        helm: [
          {
            chart: 'metallb', values: { speaker: { enabled: false } }, valuesFrom: { secretRef: null }
          },
          {
            chart: 'cert-manager', values: { replicaCount: 2 }, priorityUpgrade: true, valuesFrom: { secretRef: { name: 's', keys: ['k'] } }
          },
        ]
      }
    });

    expect(componentConfigPatch(r, 'cert-manager', { replicaCount: 3 })).toStrictEqual({
      spec: {
        componentConfiguration: {
          helm: [
            { chart: 'metallb', values: { speaker: { enabled: false } } },
            {
              chart: 'cert-manager', priorityUpgrade: true, values: { replicaCount: 3 }, valuesFrom: { secretRef: { name: 's', keys: ['k'] } }
            },
          ]
        }
      }
    });
  });

  it('removes the entry of a chart without values, and the whole field with the last entry', () => {
    const r = release({ componentConfiguration: { helm: [{ chart: 'metallb', values: { a: 1 } }, { chart: 'cert-manager', values: { replicaCount: 2 } }] } });

    expect(componentConfigPatch(r, 'cert-manager', null)).toStrictEqual({ spec: { componentConfiguration: { helm: [{ chart: 'metallb', values: { a: 1 } }] } } });
    expect(componentConfigPatch(release({ componentConfiguration: { helm: [{ chart: 'cert-manager', values: { replicaCount: 2 } }] } }), 'cert-manager', null)).toStrictEqual({ spec: { componentConfiguration: null } });
  });
});

describe('when values can be changed', () => {
  it('not without a Release, nor with one whose version was never applied', () => {
    expect(configureBlock(null)).toBe('noRelease');
    expect(configureBlock(release({}, { version: '' }))).toBe('neverApplied');
  });

  it('after an upgrade, after a change, and after a change that failed', () => {
    expect(configureBlock(release({}, { conditions: applied }))).toBe('');
    expect(configureBlock(release({}, { conditions: configOnly(['True', 'Succeeded'], ['True', 'Succeeded']) }))).toBe('');
    expect(configureBlock(release({}, { conditions: configOnly(['False', 'Failed', 'Chart cert-manager upgrade failed'], ['False', 'Failed']) }))).toBe('');
  });

  it('not while something is applied, and not while an upgrade to another version is open', () => {
    expect(configureBlock(release({}, { conditions: configOnly(['False', 'InProgress'], ['False', 'InProgress']) }))).toBe('upgradeRunning');
    expect(configureBlock(release({}, { observedGeneration: 1, conditions: applied }))).toBe('upgradeRunning');
    expect(configureBlock(release({ version: '1.37.3-1.1' }, { conditions: applied }))).toBe('upgradeRunning');
  });
});

describe('progress of a change', () => {
  it('is none for the conditions of an upgrade', () => {
    expect(componentsOnly(release({}, { conditions: applied }))).toBe(false);
    expect(componentChange(release({}, { conditions: applied }))).toStrictEqual({ state: 'none', message: '' });
    expect(componentChange(null).state).toBe('none');
  });

  it('follows the conditions of the chart phases', () => {
    expect(componentChange(release({}, { conditions: configOnly(['False', 'Pending'], ['False', 'Pending']) })).state).toBe('pending');
    expect(componentChange(release({}, { conditions: configOnly(['False', 'InProgress', 'Helm charts in progress (0/1 completed, 2 skipped)'], ['False', 'InProgress']) }))).toStrictEqual({ state: 'inProgress', message: 'Helm charts in progress (0/1 completed, 2 skipped)' });
    expect(componentChange(release({}, { conditions: configOnly(['True', 'Succeeded', 'All 1 Helm charts upgraded successfully (2 skipped)'], ['True', 'Succeeded']) }))).toStrictEqual({ state: 'applied', message: 'All 1 Helm charts upgraded successfully (2 skipped)' });
  });

  it('gives the failure with Helm\'s error, also when only the Applied condition failed', () => {
    const msg = 'Chart cert-manager upgrade failed: 2 attempts of the Helm job have failed: Error: UPGRADE FAILED: got string, want integer';

    expect(componentChange(release({}, { conditions: configOnly(['False', 'Failed', msg], ['False', 'Failed', 'HelmChartsUpgraded failed']) }))).toStrictEqual({ state: 'failed', message: msg });
    expect(componentChange(release({}, { conditions: configOnly(['False', 'Pending'], ['False', 'Failed', 'Unknown chart references: nope']) }))).toStrictEqual({ state: 'failed', message: 'Unknown chart references: nope' });
  });

  it('is none while the conditions are those of the spec before the edit', () => {
    expect(componentChange(release({}, { observedGeneration: 1, conditions: configOnly(['True', 'Succeeded'], ['True', 'Succeeded']) })).state).toBe('none');
  });
});
