import {
  DEFAULT_ROLLOUT, RETRY_ANNOTATION, catchUp, failedAttempts, fitRollout, giveUp, isMissingRight, isWebhookRefusal, refusalReason, targetFor, appliedVersion, buildRelease, clusterPreflight, compareVersions, maxControlPlaneConcurrency, nodeFacts, releaseProgress, retryPatch, rolloutOf, rolloutProblems, rolloutSpec, upgradeFailure, offeredReleases, parseManifestRef, parseVersion, pickedText, preflight, preflightPassed, planPendingNodes, runningByPool, runningKubernetes, selects,
  upgradePhases, upgradeReadiness, upgradeState
} from '../release';
import webhookOrder from './webhook-order.json';

const c = (type: string, status: string, reason: string, message = '') => ({
  type, status, reason, message, lastTransitionTime: '2026-11-17T03:00:00Z'
});

/** The Release of lab run H after it finished (lab/t33-validation/results/run-h/release-final.yaml). */
const applied = {
  metadata: {
    name: 'demo-release', namespace: 'elemental-system', generation: 2
  },
  spec:   { registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.2-20.6-t33' },
  status: {
    observedGeneration: 2,
    version:            '1.37.2-20.6-t33',
    conditions:         [
      c('LCMUpgraded', 'True', 'Succeeded'), c('ManifestResolved', 'True', 'Succeeded'), c('PriorityHelmChartsUpgraded', 'True', 'Succeeded'), c('OSUpgraded', 'True', 'Succeeded', 'All nodes upgraded successfully'),
      c('KubernetesUpgraded', 'True', 'Succeeded'), c('HelmChartsUpgraded', 'True', 'Succeeded'), c('Applied', 'True', 'Succeeded'),
    ],
  },
};
const running = {
  metadata: {
    name: 'demo-release', namespace: 'elemental-system', generation: 2
  },
  spec:   { registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.2-20.6-t33' },
  status: {
    observedGeneration: 2,
    version:            '1.37.1-17.1-t33',
    conditions:         [
      c('LCMUpgraded', 'True', 'Succeeded'), c('ManifestResolved', 'True', 'Succeeded'), c('PriorityHelmChartsUpgraded', 'False', 'Skipped'), c('OSUpgraded', 'False', 'InProgress', 'currently applying on demo-cp-1'),
      c('KubernetesUpgraded', 'False', 'Pending'), c('HelmChartsUpgraded', 'False', 'Pending'), c('Applied', 'False', 'InProgress'),
    ],
  },
};

describe('parseManifestRef', () => {
  it('splits repository and version, also with a registry port', () => {
    expect(parseManifestRef('192.0.2.5:5000/t33/rke2-manifest:1.37.1-17.1-t33')).toStrictEqual({ registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.1-17.1-t33' });
    expect(parseManifestRef('oci://registry.suse.com/beta/uc/rke2/rke2-manifest:1.37.2-20.3')).toStrictEqual({ registry: 'registry.suse.com/beta/uc/rke2/rke2-manifest', version: '1.37.2-20.3' });
  });

  it('returns null without a version', () => {
    expect(parseManifestRef('192.0.2.5:5000/t33/rke2-manifest')).toBeNull();
    expect(parseManifestRef('')).toBeNull();
    expect(parseManifestRef('1.37.2-20.3')).toBeNull();
  });
});

describe('compareVersions', () => {
  it.each([
    ['1.37.2-20.3', '1.37.1-17.1', 1],
    ['1.37.1-17.1', '1.37.2-20.3', -1],
    ['1.37.2-20.6-t33', '1.37.2-20.3-t33', 1],
    ['1.37.2-20.3', '1.37.2-20.3', 0],
    ['1.37.2-20.10', '1.37.2-20.9', 1],
    ['1.38.0-1.1', '1.37.9-99.9', 1],
    ['1.37.2', '1.37.2-20.3', 1],
    ['v1.37.2-20.3', '1.37.2-20.3', 0],
  ])('%s against %s', (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
  });

  it('does not guess for something that is not a version', () => {
    expect(compareVersions('latest', '1.37.2-20.3')).toBeNaN();
    expect(compareVersions('', '1.37.2-20.3')).toBeNaN();
    expect(compareVersions('1.37.2-20.3', 'latest')).toBeNaN();
  });
});

describe('compareVersions is the order of the Lifecycle Manager webhook, not semantic versioning', () => {
  // Every ordered pair of 43 versions, decided by the webhook's own function (see the comment in the file).
  const table = webhookOrder as unknown as { versions: string[]; rows: [string, string, number | null][] };

  it('agrees with the webhook on every pair of its table', () => {
    expect(table.rows).toHaveLength(table.versions.length * table.versions.length);
    const differ = table.rows.filter(([neu, applied, result]) => {
      const ui = compareVersions(neu, applied);

      return result === null ? !Number.isNaN(ui) : Math.sign(ui) !== result;
    }).map(([neu, applied, result]) => `new ${ JSON.stringify(neu) } applied ${ JSON.stringify(applied) }: webhook ${ result }, here ${ compareVersions(neu, applied) }`);

    expect(differ).toStrictEqual([]);
  });

  it('accepts exactly what the webhook accepts as a version', () => {
    table.versions.forEach((v) => {
      const accepted = table.rows.some(([neu, , result]) => neu === v && result !== null);

      expect(`${ v }: ${ parseVersion(v) !== null }`).toBe(`${ v }: ${ accepted }`);
    });
  });

  it.each([
    // a published build after the base of a carried release: a number against a text is compared as text
    ['1.37.2-26.4', '1.37.2-26.3-e3p.1', 1],
    ['1.37.2-26.9', '1.37.2-26.3-e3p.1', 1],
    ['1.37.2-26.30', '1.37.2-26.3-e3p.1', 1],
    ['1.37.2-26.10', '1.37.2-26.3-e3p.1', -1],
    ['1.37.2-26.3-e3p.1', '1.37.2-26.4', -1],
    ['1.37.2-27.1', '1.37.2-26.3-e3p.1', 1],
    // the carried release over its base and over the carried release before it
    ['1.37.2-26.3-e3p.1', '1.37.2-26.3', 1],
    ['1.37.2-26.3', '1.37.2-26.3-e3p.1', -1],
    ['1.37.2-26.3-e3p.1', '1.37.2-20.3-e3p.1', 1],
    ['1.37.2-26.3', '1.37.2-20.3-e3p.1', 1],
    // numbers stay numbers
    ['1.37.2-26.3-e3p.10', '1.37.2-26.3-e3p.9', 1],
    ['1.37.2-100.1', '1.37.2-27.1', 1],
    // generic versions: only the numeric fields count
    ['1.37.2-26.3_x', '1.37.2-20.1', 0],
    ['1.37.2.1', '1.37.2-26.3', 1],
    ['1.37', '1.37.2-26.3', -1],
  ])('%s over %s', (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
  });

  it('is not transitive: no list that holds such a triple has one right order', () => {
    expect(compareVersions('1.37.2-26.3-e3p.1', '1.37.2-26.10')).toBeGreaterThan(0);
    expect(compareVersions('1.37.2-26.4', '1.37.2-26.3-e3p.1')).toBeGreaterThan(0);
    expect(compareVersions('1.37.2-26.10', '1.37.2-26.4')).toBeGreaterThan(0);
  });

  it('a semantic new version against an applied one that is not: the webhook answers with an error', () => {
    expect(compareVersions('1.37.2-26.3', '1.37')).toBeNaN();
    expect(compareVersions('1.37', '1.37.2-26.3')).toBeLessThan(0);
  });
});

describe('offeredReleases follows the webhook for a cluster on a carried release', () => {
  const repo = 'registry.example/rke2-manifest';
  const known = ['1.37.2-26.3', '1.37.2-26.3-e3p.1', '1.37.2-26.4', '1.37.2-26.10', '1.37.2-27.1', '1.37.2-20.3-e3p.1'].map((version) => ({
    registry: repo, version, source: 'catalog' as const, lineage: 'suse-core'
  }));

  it('offers 26.4 and 27.1 (the webhook accepts them), not 26.10 and not the base (it refuses them)', () => {
    const offered = offeredReleases(known, { registry: repo, version: '1.37.2-26.3-e3p.1' }, 'suse-core');

    expect(offered.filter((o) => !o.blocked).map((o) => o.version)).toStrictEqual(['1.37.2-27.1', '1.37.2-26.4']);
    expect(offered.filter((o) => o.blocked === 'notNewer').map((o) => o.version).sort()).toStrictEqual(['1.37.2-20.3-e3p.1', '1.37.2-26.10', '1.37.2-26.3', '1.37.2-26.3-e3p.1']);
  });

  it('from the published start release: the newest carried release is first', () => {
    const offered = offeredReleases(known, { registry: repo, version: '1.37.1-17.1' }, 'suse-core').filter((o) => !o.blocked).map((o) => o.version);

    expect(offered[0]).toBe('1.37.2-27.1');
    expect(offered.indexOf('1.37.2-26.3-e3p.1')).toBeLessThan(offered.indexOf('1.37.2-26.3'));
    expect(offered).toHaveLength(6);
  });
});

describe('upgradeState and upgradePhases', () => {
  it('no Release: nothing was ever applied', () => {
    expect(upgradeState(null)).toBe('none');
    expect(appliedVersion(null)).toBe('');
  });

  it('applied', () => {
    expect(upgradeState(applied)).toBe('applied');
    expect(upgradePhases(applied).map((p) => p.state)).toStrictEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(appliedVersion(applied)).toBe('1.37.2-20.6-t33');
  });

  it('running: phases in the order the Lifecycle Manager runs them, with its messages', () => {
    expect(upgradeState(running)).toBe('inProgress');
    expect(upgradePhases(running).map((p) => `${ p.type }:${ p.state }`)).toStrictEqual([
      'ManifestResolved:done', 'LCMUpgraded:done', 'PriorityHelmChartsUpgraded:skipped', 'OSUpgraded:active', 'KubernetesUpgraded:waiting', 'HelmChartsUpgraded:waiting',
    ]);
    expect(upgradePhases(running)[3].message).toBe('currently applying on demo-cp-1');
    expect(appliedVersion(running)).toBe('1.37.1-17.1-t33');
  });

  it('failed: the failing phase and its message (run G: deadline exceeded, giving up)', () => {
    const failed = JSON.parse(JSON.stringify(running));

    failed.status.conditions[3] = c('OSUpgraded', 'False', 'Failed', 'Plan failed: DeadlineExceeded. Giving up after 3 retries');
    failed.status.conditions[6] = c('Applied', 'False', 'Failed', 'OSUpgraded failed');
    expect(upgradeState(failed)).toBe('failed');
    expect(upgradePhases(failed)[3]).toMatchObject({ state: 'error', message: 'Plan failed: DeadlineExceeded. Giving up after 3 retries' });
  });

  it('just edited: the old conditions are not shown as the new upgrade\'s progress', () => {
    const edited = JSON.parse(JSON.stringify(applied));

    edited.metadata.generation = 3;
    edited.spec.version = '1.38.0-1.1';
    expect(upgradeState(edited)).toBe('pending');
    expect(upgradePhases(edited).every((p) => p.state === 'waiting')).toBe(true);
  });

  it('Applied True for an older version is not "applied" for the new one', () => {
    const stale = JSON.parse(JSON.stringify(applied));

    stale.status.version = '1.37.1-17.1-t33';
    expect(upgradeState(stale)).toBe('inProgress');
  });
});

describe('offeredReleases', () => {
  const current = { registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.1-17.1-t33' };
  const known = [
    {
      registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.1-17.1-t33', source: 'image' as const
    },
    {
      registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.2-20.6-t33', source: 'image' as const
    },
    {
      registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.2-20.6-t33', source: 'cluster' as const
    },
    {
      registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.36.9-1.1', source: 'cluster' as const
    },
    {
      registry: 'registry.example/solutions/harvester-manifest', version: '1.38.0-1.1', source: 'nodeImage' as const
    },
    {
      registry: '192.0.2.5:5000/t33/rke2-manifest', version: 'latest', source: 'cluster' as const
    },
  ];

  it('offers only newer releases of the same line, newest first, each once, and says why the others are not offered', () => {
    const out = offeredReleases(known, current);

    expect(out.filter((o) => !o.blocked).map((o) => o.version)).toStrictEqual(['1.37.2-20.6-t33']);
    expect(Object.fromEntries(out.filter((o) => o.blocked).map((o) => [o.version, o.blocked]))).toStrictEqual({
      '1.37.1-17.1-t33': 'notNewer', '1.36.9-1.1': 'notNewer', '1.38.0-1.1': 'otherLineage', latest: 'notComparable'
    });
  });

  it('offers everything when the current release is not known', () => {
    expect(offeredReleases(known, null).every((o) => !o.blocked)).toBe(true);
  });
});

describe('buildRelease', () => {
  const target = { registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.2-20.6-t33' };

  it('is one object with two fields', () => {
    expect(buildRelease('demo', target)).toStrictEqual({
      apiVersion: 'lifecycle.suse.com/v1alpha1',
      kind:       'Release',
      metadata:   { name: 'demo-release', namespace: 'elemental-system' },
      spec:       { version: '1.37.2-20.6-t33', registry: '192.0.2.5:5000/t33/rke2-manifest' },
    });
  });

  it('edits the cluster\'s existing Release instead of adding a second one', () => {
    expect(buildRelease('demo', target, { metadata: { name: 'first', namespace: 'elsewhere' } }).metadata).toStrictEqual({ name: 'first', namespace: 'elsewhere' });
  });
});

describe('preflight', () => {
  const node = (name: string, ready = true, unschedulable = false) => ({
    metadata: { name, labels: { 'node-role.kubernetes.io/control-plane': 'true', 'node-role.kubernetes.io/etcd': 'true' } },
    spec:     { unschedulable },
    status:   {
      conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
      nodeInfo:   {
        kubeletVersion: 'v1.37.1+rke2r1', osImage: 'SUSE Linux Enterprise Server 16.1', kernelVersion: '6.12.0-160100.8-default'
      }
    },
  });
  const target = { registry: '192.0.2.5:5000/t33/rke2-manifest', version: '1.37.2-20.6-t33' };
  const result = (checks: any[]) => Object.fromEntries(checks.map((x) => [x.key, x.passed]));

  it('passes for a healthy cluster once the dry run was accepted', () => {
    const checks = preflight(nodeFacts([node('a'), node('b')]), null, target, '');

    expect(result(checks)).toStrictEqual({
      nodesReady: true, noneCordoned: true, noUpgradeRunning: true, newer: true, accepted: true
    });
    expect(preflightPassed(checks)).toBe(true);
  });

  it('compares with the release the cluster was created from while no Release exists', () => {
    const checks = preflight(nodeFacts([node('a')]), null, { ...target, version: '1.37.1-17.1-t33' }, '', '1.37.1-17.1-t33');

    expect(checks.find((x) => x.key === 'newer')).toMatchObject({ passed: false, params: { current: '1.37.1-17.1-t33' } });
    expect(preflightPassed(checks)).toBe(false);
  });

  it('does not pass before the dry run answered', () => {
    expect(preflightPassed(preflight(nodeFacts([node('a')]), null, target, undefined))).toBe(false);
  });

  it('shows the cluster\'s refusal', () => {
    const checks = preflight(nodeFacts([node('a')]), applied, { ...target, version: '1.37.1-17.1-t33' }, 'new version must be greater than the currently applied one ("1.37.2-20.6-t33")');

    expect(result(checks)).toMatchObject({ newer: false, accepted: false });
    expect(checks.find((x) => x.key === 'accepted')?.params.error).toContain('must be greater');
    expect(preflightPassed(checks)).toBe(false);
  });

  it('fails for a node that is not Ready or is cordoned, and names it', () => {
    const checks = preflight(nodeFacts([node('a', false), node('b', true, true)]), null, target, '');

    expect(checks[0]).toMatchObject({ passed: false, params: { nodes: 'a' } });
    expect(checks[1]).toMatchObject({ passed: false, params: { nodes: 'b' } });
    expect(preflightPassed(checks)).toBe(false);
  });

  it('fails while another upgrade is running', () => {
    expect(result(preflight(nodeFacts([node('a')]), running, { ...target, version: '1.38.0-1.1' }, '')).noUpgradeRunning).toBe(false);
  });

  it('a check that could not be made is shown as unknown and does not block', () => {
    const checks = preflight(null, null, target, '');

    expect(result(checks)).toMatchObject({ nodesReady: null, noneCordoned: null });
    expect(preflightPassed(checks)).toBe(true);
  });

  it('reads node facts', () => {
    expect(nodeFacts([node('a', true, true)])[0]).toStrictEqual({
      name: 'a', ready: true, cordoned: true, kubelet: 'v1.37.1+rke2r1', osImage: 'SUSE Linux Enterprise Server 16.1', kernel: '6.12.0-160100.8-default', roles: 'control-plane, etcd'
    });
  });
});

describe('running Kubernetes versions', () => {
  it('counts nodes per version, newest first, and ignores nodes that reported nothing', () => {
    expect(runningKubernetes(['v1.37.1+rke2r1', 'v1.37.2+rke2r1', '', 'v1.37.1+rke2r1'])).toEqual([{ version: 'v1.37.2+rke2r1', nodes: 1 }, { version: 'v1.37.1+rke2r1', nodes: 2 }]);
    expect(runningKubernetes([])).toEqual([]);
  });

  const machines = [
    {
      pool: 'c1-cp', node: 'c1-cp-a', kubelet: 'v1.37.1+rke2r1'
    },
    {
      pool: 'c1-md-0', node: 'c1-md-0-a', kubelet: 'v1.37.1+rke2r1'
    },
    {
      pool: 'c1-md-0', node: '', kubelet: ''
    },
  ];

  it('uses the version Cluster API copied from the node when the workload cluster cannot be read', () => {
    const r = runningByPool(machines, null);

    expect(r.all).toEqual([{ version: 'v1.37.1+rke2r1', nodes: 2 }]);
    expect(r.pools['c1-md-0']).toEqual([{ version: 'v1.37.1+rke2r1', nodes: 1 }]);
  });

  it('prefers what the node itself reports: after an upgrade in place the header follows the nodes, not Cluster API', () => {
    const r = runningByPool(machines, { 'c1-cp-a': 'v1.37.2+rke2r1', 'c1-md-0-a': 'v1.37.1+rke2r1' });

    expect(r.all).toEqual([{ version: 'v1.37.2+rke2r1', nodes: 1 }, { version: 'v1.37.1+rke2r1', nodes: 1 }]);
    expect(r.pools['c1-cp']).toEqual([{ version: 'v1.37.2+rke2r1', nodes: 1 }]);
  });

  it('falls back to the nodes alone when the user cannot list machines, and to nothing when neither is known', () => {
    expect(runningByPool([], { a: 'v1.37.2+rke2r1', b: 'v1.37.2+rke2r1' }).all).toEqual([{ version: 'v1.37.2+rke2r1', nodes: 2 }]);
    expect(runningByPool([], null)).toEqual({ all: [], pools: {} });
  });
});

/**
 * Ready for an upgrade. The objects are cut down from what the tenant read on the lab cluster e3p-uic-c0 on
 * 2026-11-19 (lab/ui-carry/evidence/recon/takeover.jsonl in the parity repository): before and after Rancher
 * replaced the upgrade controller the release had installed.
 */
describe('upgradeReadiness', () => {
  // Rancher's catalog labels the release it installed with its chart repository; the release's own chart has no such label
  const app = (version: string, state = 'deployed', repo = version === '110.0.0' ? 'rancher-charts' : '') => ({
    metadata: { labels: repo ? { 'catalog.cattle.io/cluster-repo-name': repo } : {} },
    spec:     { chart: { metadata: { name: 'system-upgrade-controller', version } }, info: { status: state } },
    status:   { summary: { state } },
  });
  const deployment = (image: string, generation: number, st: any) => ({
    metadata: { generation }, spec: { replicas: 1, template: { spec: { containers: [{ image }] } } }, status: st
  });
  const up = {
    observedGeneration: 2, replicas: 1, updatedReplicas: 1, availableReplicas: 1
  };
  const plan = (name: string, complete: string, applying?: string[]) => ({ metadata: { name }, status: { applying, conditions: [{ type: 'Complete', status: complete }, { type: 'Validated', status: 'True' }] } });
  const settled = {
    wantedChart: '110.0.0',
    app:         app('110.0.0'),
    deployment:  deployment('rancher/system-upgrade-controller:v0.20.1', 2, up),
    plans:       [plan('system-agent-upgrader', 'True'), plan('system-agent-upgrader-windows', 'True')],
  };
  const byKey = (r: any, key: string) => r.checks.find((c: any) => c.key === key);

  it('is ready when the chart is the one of Rancher\'s setting, the controller is rolled out and no plan is being applied', () => {
    const r = upgradeReadiness(settled);

    expect(r.state).toBe('ready');
    expect(r.checks.map((c) => c.passed)).toEqual([true, true, true]);
  });

  it('waits while the controller is still the one the release installed (the state right after the import)', () => {
    const r = upgradeReadiness({
      ...settled, app: app('109.0.2'), deployment: deployment('rancher/system-upgrade-controller:v0.19.1', 1, { ...up, observedGeneration: 1 })
    });

    expect(r.state).toBe('waiting');
    expect(byKey(r, 'chart')).toMatchObject({
      passed: false, code: 'other', params: { have: '109.0.2', want: '110.0.0' }
    });
    expect(byKey(r, 'controller').passed).toBe(true);
  });

  it('waits while no controller is installed at all, and while Helm is still installing Rancher\'s chart', () => {
    expect(upgradeReadiness({
      ...settled, app: null, deployment: null, plans: []
    }).checks.map((c) => `${ c.key }:${ c.code }`)).toEqual(['chart:missing', 'controller:missing', 'plans:ok']);
    expect(byKey(upgradeReadiness({ ...settled, app: app('110.0.0', 'pending-upgrade') }), 'chart')).toMatchObject({ passed: false, code: 'notDeployed' });
  });

  it('waits while the new controller is being rolled out', () => {
    const r = upgradeReadiness({
      ...settled,
      deployment: deployment('rancher/system-upgrade-controller:v0.20.1', 2, {
        observedGeneration: 2, replicas: 2, updatedReplicas: 1, availableReplicas: 1
      })
    });

    expect(r.state).toBe('waiting');
    expect(byKey(r, 'controller')).toMatchObject({ passed: false, code: 'rollingOut' });
    expect(byKey(upgradeReadiness({ ...settled, deployment: deployment('x', 3, up) }), 'controller').passed).toBe(false);
  });

  it('waits while Rancher\'s node agent plan is being applied, and names the plan and its nodes', () => {
    const r = upgradeReadiness({ ...settled, plans: [plan('system-agent-upgrader', 'False', ['c0-cp-a', 'c0-md-0-b']), plan('system-agent-upgrader-windows', 'True')] });

    expect(r.state).toBe('waiting');
    expect(byKey(r, 'plans')).toMatchObject({ passed: false, params: { plans: 'system-agent-upgrader (c0-cp-a, c0-md-0-b)' } });
  });

  // As read on e3p-uic-c1 at 16:19Z: the Plan, and the node label the controller sets when it is done with a node
  const agentPlan = {
    metadata: { name: 'system-agent-upgrader' },
    spec:     {
      nodeSelector: {
        matchExpressions: [{
          key: 'kubernetes.io/os', operator: 'In', values: ['linux']
        }]
      }
    },
    status: { latestHash: '1b4a1b', conditions: [{ type: 'Complete', status: 'True' }] },
  };
  const node = (name: string, labels: any) => ({ metadata: { name, labels: { 'kubernetes.io/os': 'linux', ...labels } } });

  it('waits for a node that has just joined: the Plan says Complete, the node does not carry its label yet', () => {
    const done = node('c1-cp-a', { 'plan.upgrade.cattle.io/system-agent-upgrader': '1b4a1b' });
    const joined = node('c1-md-0-new', {});
    const old = node('c1-md-0-old', { 'plan.upgrade.cattle.io/system-agent-upgrader': 'an-older-hash' });

    expect(planPendingNodes(agentPlan, [done, joined, old])).toEqual(['c1-md-0-new', 'c1-md-0-old']);
    const r = upgradeReadiness({
      ...settled, plans: [agentPlan], nodes: [done, joined]
    });

    expect(r.state).toBe('waiting');
    expect(byKey(r, 'plans')).toMatchObject({ passed: false, params: { plans: 'system-agent-upgrader (c1-md-0-new)' } });
    expect(upgradeReadiness({
      ...settled, plans: [agentPlan], nodes: [done]
    }).state).toBe('ready');
  });

  it('asks only the nodes a Plan selects, and nothing when the nodes or the hash are not known', () => {
    const windows = {
      ...agentPlan,
      metadata: { name: 'system-agent-upgrader-windows' },
      spec:     {
        nodeSelector: {
          matchExpressions: [{
            key: 'kubernetes.io/os', operator: 'In', values: ['windows']
          }]
        }
      }
    };

    expect(planPendingNodes(windows, [node('a', {})])).toEqual([]);
    expect(planPendingNodes(agentPlan, null)).toEqual([]);
    expect(planPendingNodes({ ...agentPlan, status: {} }, [node('a', {})])).toEqual([]);
    expect(selects({
      matchLabels:      { x: '1' },
      matchExpressions: [{ key: 'y', operator: 'Exists' }, { key: 'z', operator: 'DoesNotExist' }, {
        key: 'x', operator: 'NotIn', values: ['2']
      }]
    }, { x: '1', y: '' })).toBe(true);
    expect(selects({
      matchExpressions: [{
        key: 'y', operator: 'Gt', values: ['1']
      }]
    }, { y: '2' })).toBeNull();
    expect(selects(undefined, {})).toBeNull();
  });

  it('does not wait for a plan the controller has not evaluated yet when nothing else is open (a plan without conditions matches no rule)', () => {
    expect(byKey(upgradeReadiness({ ...settled, plans: [{ metadata: { name: 'new' } }] }), 'plans').passed).toBe(true);
  });

  it('is unknown, not waiting, when something could not be read; a failed check still wins', () => {
    expect(upgradeReadiness({ ...settled, wantedChart: undefined }).state).toBe('unknown');
    expect(upgradeReadiness({ ...settled, plans: undefined }).state).toBe('unknown');
    expect(upgradeReadiness({
      ...settled, deployment: undefined, app: app('109.0.2')
    }).state).toBe('waiting');
  });

  it('is unknown when the chart has the right version but Rancher did not install it (cluster created from a release that ships the same chart)', () => {
    const r = upgradeReadiness({ ...settled, app: app('110.0.0', 'deployed', '') });

    expect(byKey(r, 'chart')).toMatchObject({ passed: null, code: 'notByRancher' });
    expect(r.state).toBe('unknown');
  });

  it('waits for the Lifecycle Manager when the caller says the cluster does not serve the Release API yet', () => {
    const r = upgradeReadiness({ ...settled, releaseApi: false });

    expect(r.state).toBe('waiting');
    expect(r.checks[0]).toMatchObject({
      key: 'lifecycleManager', passed: false, code: 'missing'
    });
    expect(upgradeReadiness({ ...settled, releaseApi: true }).checks.map((c) => c.passed)).toEqual([true, true, true, true]);
    expect(upgradeReadiness(settled).checks.map((c) => c.key)).toEqual(['chart', 'controller', 'plans']);
  });

  it('passes the chart check when Rancher installs no controller of its own (empty setting)', () => {
    expect(byKey(upgradeReadiness({
      ...settled, wantedChart: '', app: app('109.0.2')
    }), 'chart')).toMatchObject({ passed: true, code: 'notManaged' });
  });

  it('blocks the pre-flight while waiting, and only warns when unknown', () => {
    const nodes = nodeFacts([{ metadata: { name: 'a' }, status: { conditions: [{ type: 'Ready', status: 'True' }], nodeInfo: {} } }]);
    const target = { registry: 'r/rke2-manifest', version: '1.37.2-20.3' };
    const checks = (state: any) => preflight(nodes, null, target, '', '1.37.1-17.1', state);

    expect(checks('waiting')[0]).toMatchObject({ key: 'settled', passed: false });
    expect(preflightPassed(checks('waiting'))).toBe(false);
    expect(preflightPassed(checks('ready'))).toBe(true);
    expect(checks('unknown')[0].passed).toBeNull();
    expect(preflightPassed(checks('unknown'))).toBe(true);
    expect(preflight(nodes, null, target, '', '1.37.1-17.1').map((c) => c.key)).not.toContain('settled');
  });
});

describe('pickedText', () => {
  it('reads a chosen reference, typed text, and the option object the select builds from typed text when the list has entries', () => {
    expect(pickedText('192.0.2.5:5000/e3p/rke2-manifest:1.37.2-20.3-e3p.1')).toBe('192.0.2.5:5000/e3p/rke2-manifest:1.37.2-20.3-e3p.1');
    expect(pickedText(' 1.37.2-20.3 ')).toBe('1.37.2-20.3');
    expect(pickedText({ label: '192.0.2.5:5000/e3p/rke2-manifest:1.37.2-20.3-e3p.1' })).toBe('192.0.2.5:5000/e3p/rke2-manifest:1.37.2-20.3-e3p.1');
    expect(pickedText({ value: 'r/m:1.0.0', label: '1.0.0 (node image)' })).toBe('r/m:1.0.0');
    expect(pickedText(null)).toBe('');
    expect(pickedText(undefined)).toBe('');
  });
});

// 0.7.7 (C2): a withdrawn release cannot be started from the page, also when its reference was typed by hand.
describe('preflight: a release withdrawn in the catalog', () => {
  const nodes = nodeFacts([{
    metadata: { name: 'a', labels: {} }, spec: {}, status: { conditions: [{ type: 'Ready', status: 'True' }], nodeInfo: { kubeletVersion: 'v1.37.2+rke2r1' } }
  }]);
  const target = { registry: '192.0.2.5:5000/e3p/rke2-manifest', version: '1.37.2-30.1-e3p.9' };
  const entry = (extra: any = {}) => ({
    ...target, source: 'catalog' as const, lineage: 'suse-core', ...extra
  });
  const check = (checks: any[]) => checks.find((c) => c.key === 'notWithdrawn');

  it('is refused with the reason its administrator gave, although the cluster would accept it', () => {
    const checks = preflight(nodes, null, target, '', '1.37.2-30.1-e3p.7', 'ready', entry({ withdrawn: true, withdrawnReason: 'Defective: a refused chart value is never reported. Use 1.37.2-30.1-e3p.10 or later' }));

    expect(check(checks).passed).toBe(false);
    expect(check(checks).params).toStrictEqual({
      version: '1.37.2-30.1-e3p.9', reason: 'Defective: a refused chart value is never reported. Use 1.37.2-30.1-e3p.10 or later.', hasReason: 'yes'
    });
    expect(checks.find((c) => c.key === 'accepted')?.passed).toBe(true);
    expect(preflightPassed(checks)).toBe(false);
  });

  it('is refused without a reason too, and says that none was given', () => {
    const checks = preflight(nodes, null, target, '', '1.37.2-30.1-e3p.7', 'ready', entry({ withdrawn: true, withdrawnReason: '  ' }));

    expect(check(checks).passed).toBe(false);
    expect(check(checks).params.hasReason).toBe('no');
    expect(preflightPassed(checks)).toBe(false);
  });

  it('passes for a catalog entry that is offered', () => {
    const checks = preflight(nodes, null, target, '', '1.37.2-30.1-e3p.7', 'ready', entry());

    expect(check(checks).passed).toBe(true);
    expect(preflightPassed(checks)).toBe(true);
  });

  it('is unknown, and does not block, for a target the catalog does not hold: the Lifecycle Manager decides', () => {
    const checks = preflight(nodes, null, target, '', '1.37.2-30.1-e3p.7', 'ready', null);

    expect(check(checks).passed).toBeNull();
    expect(preflightPassed(checks)).toBe(true);
    // ... and the Lifecycle Manager's refusal of a release withdrawn in its registry blocks through the dry run
    const refused = preflight(nodes, null, target, 'release 1.37.2-30.1-e3p.9 is not a valid upgrade for this cluster: release 1.37.2-30.1-e3p.9 is withdrawn by its publisher and can not be applied: Defective', '1.37.2-30.1-e3p.7', 'ready', null);

    expect(preflightPassed(refused)).toBe(false);
    expect(refused.find((c) => c.key === 'accepted')?.params.error).toContain('withdrawn by its publisher');
  });

  it('is left out where the picker does not read the catalog, and stands before the dry run in the list', () => {
    expect(preflight(nodes, null, target, '', '1.37.2-30.1-e3p.7', 'ready').map((c) => c.key)).not.toContain('notWithdrawn');
    expect(preflight(nodes, null, target, '', '1.37.2-30.1-e3p.7', 'ready', entry()).map((c) => c.key)).toStrictEqual(['settled', 'nodesReady', 'noneCordoned', 'noUpgradeRunning', 'newer', 'notWithdrawn', 'accepted']);
  });
});

describe('clusterPreflight: the checks the Lifecycle Manager made in the cluster', () => {
  const release = (preflightStatus: any, extra: any = {}) => ({
    metadata: { generation: 3 },
    spec:     { version: '1.37.2-32.1-e3p.2', registry: '192.0.2.5:5000/e3p/rke2-manifest' },
    status:   {
      version:            '1.37.2-32.1-e3p.1',
      observedGeneration: 3,
      preflight:          preflightStatus,
      conditions:         [
        {
          type: 'PreflightPassed', status: preflightStatus?.passed ? 'True' : 'False', reason: preflightStatus?.passed ? 'Succeeded' : 'Failed', message: preflightStatus?.passed ? 'All checks passed' : 'The upgrade does not start: RegistryReachable: The release manifest can not be read'
        },
        {
          type: 'Applied', status: 'False', reason: preflightStatus?.passed ? 'InProgress' : 'Failed', message: ''
        },
      ],
      ...extra,
    },
  });
  const failed = {
    version:   '1.37.2-32.1-e3p.2',
    passed:    false,
    checkedAt: '2026-12-06T10:00:00Z',
    checks:    [
      {
        name: 'UpgradePath', state: 'Unknown', message: 'could not be checked'
      },
      {
        name: 'RegistryReachable', state: 'Failed', message: 'The release manifest 192.0.2.5:5000/e3p/rke2-manifest:1.37.2-32.1-e3p.2 can not be read: no route to host'
      },
      {
        name: 'NodeDiskSpace', state: 'Passed', message: 'No node of 5 reports disk pressure'
      },
    ]
  };

  it('shows every check with its state and the Lifecycle Manager\'s own sentence, and says the upgrade is blocked', () => {
    const pf = clusterPreflight(release(failed));

    expect(pf.present).toBe(true);
    expect(pf.passed).toBe(false);
    expect(pf.blocked).toBe(true);
    expect(pf.version).toBe('1.37.2-32.1-e3p.2');
    expect(pf.checkedAt).toBe('2026-12-06T10:00:00Z');
    expect(pf.checks.map((c) => `${ c.name }=${ c.state }`)).toStrictEqual(['UpgradePath=Unknown', 'RegistryReachable=Failed', 'NodeDiskSpace=Passed']);
    expect(pf.checks[1].message).toContain('no route to host');
    expect(pf.summary).toContain('The upgrade does not start: RegistryReachable');
  });

  it('is not blocked when the checks passed', () => {
    const pf = clusterPreflight(release({
      ...failed, passed: true, checks: failed.checks.map((c) => ({ ...c, state: 'Passed' }))
    }));

    expect(pf.present).toBe(true);
    expect(pf.passed).toBe(true);
    expect(pf.blocked).toBe(false);
  });

  it('is absent for an older Lifecycle Manager, for another version than the spec, and while the status is of the spec before', () => {
    expect(clusterPreflight(null).present).toBe(false);
    expect(clusterPreflight(release(undefined)).present).toBe(false);
    expect(clusterPreflight(release({ ...failed, version: '1.37.2-32.1-e3p.1' })).present).toBe(false);
    expect(clusterPreflight({ ...release(failed), metadata: { generation: 4 } }).present).toBe(false);
  });

  it('reads a state it does not know as unknown and leaves out entries without a name', () => {
    const pf = clusterPreflight(release({
      ...failed,
      checks: [{
        name: 'New', state: 'Skipped', message: 'x'
      }, { state: 'Failed' }]
    }));

    expect(pf.checks).toStrictEqual([{
      name: 'New', state: 'Unknown', message: 'x'
    }]);
  });
});

describe('releaseProgress: the progress value the Lifecycle Manager states', () => {
  const release = (progress: any, generation = 2, observed = 2) => ({
    metadata: { generation }, spec: { version: '1.37.2-32.1-e3p.2' }, status: { observedGeneration: observed, progress }
  });

  it('gives the percent, n of m nodes, the phase and the nodes at work', () => {
    expect(releaseProgress(release({
      percent: 46, nodesUpgraded: 2, nodesTotal: 5, phase: 'OS', currentNodes: ['cp-c'], summary: '2 of 5 nodes upgraded (46%), phase OS'
    }))).toStrictEqual({
      present: true, percent: 46, nodesUpgraded: 2, nodesTotal: 5, phase: 'OS', currentNodes: ['cp-c']
    });
  });

  it('is complete at 100 and has no nodes at work then', () => {
    const p = releaseProgress(release({
      percent: 100, nodesUpgraded: 5, nodesTotal: 5, phase: 'Done'
    }));

    expect(p.percent).toBe(100);
    expect(p.currentNodes).toStrictEqual([]);
  });

  it('is absent for an older Lifecycle Manager and while the status is of the spec before: the page then shows no number', () => {
    expect(releaseProgress(null).present).toBe(false);
    expect(releaseProgress(release(undefined)).present).toBe(false);
    expect(releaseProgress(release({
      percent: 80, nodesUpgraded: 4, nodesTotal: 5
    }, 3, 2)).present).toBe(false);
    expect(releaseProgress(release({ nodesUpgraded: 4, nodesTotal: 5 })).present).toBe(false);
  });

  it('never shows more than 100 or a negative number', () => {
    const p = releaseProgress(release({
      percent: 250, nodesUpgraded: -1, nodesTotal: 5
    }));

    expect(p.percent).toBe(100);
    expect(p.nodesUpgraded).toBe(0);
  });
});

// 0.7.8 (C3): rollout options, a failed upgrade and its retry.
describe('rollout options (J-UPGRADE-04)', () => {
  const target = { registry: '192.0.2.5:5000/e3p/rke2-manifest', version: '1.37.2-32.1-e3p.3' };

  it('writes nothing but version and registry while every option is at its default', () => {
    expect(buildRelease('c1', target, undefined, { ...DEFAULT_ROLLOUT }).spec).toStrictEqual({ version: target.version, registry: target.registry });
    expect(buildRelease('c1', target).spec).toStrictEqual({ version: target.version, registry: target.registry });
  });

  it('writes the four controls when they differ from the defaults', () => {
    expect(buildRelease('c1', target, undefined, {
      workerConcurrency: 2, controlPlaneConcurrency: 2, drain: false, drainTimeoutMinutes: 10
    }).spec).toStrictEqual({
      version: target.version, registry: target.registry, workerConcurrency: 2, controlPlaneConcurrency: 2, disableDrain: true, drainTimeout: '10m'
    });
  });

  it('removes with null what the existing Release carries and the user set back, and only that', () => {
    const existing = {
      metadata: { name: 'r', namespace: 'elemental-system' },
      spec:     {
        version: '1.37.2-31.2-e3p.3', registry: target.registry, workerConcurrency: 2, disableDrain: true, drainTimeout: '10m0s'
      }
    };

    expect(rolloutSpec({ ...DEFAULT_ROLLOUT }, existing)).toStrictEqual({
      workerConcurrency: null, disableDrain: null, drainTimeout: null
    });
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, workerConcurrency: 2 }, existing)).toStrictEqual({
      workerConcurrency: 2, disableDrain: null, drainTimeout: null
    });
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT })).toStrictEqual({});
  });

  it('reads the options back from a Release, with defaults for what it does not state', () => {
    expect(rolloutOf({
      spec: {
        workerConcurrency: 2, controlPlaneConcurrency: 1, disableDrain: true, drainTimeout: '10m0s'
      }
    })).toStrictEqual({
      workerConcurrency: 2, controlPlaneConcurrency: 1, drain: false, drainTimeoutMinutes: 10
    });
    expect(rolloutOf({ spec: { drainTimeout: '45m' } }).drainTimeoutMinutes).toBe(45);
    expect(rolloutOf(null)).toStrictEqual(DEFAULT_ROLLOUT);
  });

  it('knows how many control plane nodes can be away without losing the etcd quorum', () => {
    expect([1, 2, 3, 4, 5, 7].map(maxControlPlaneConcurrency)).toStrictEqual([1, 1, 1, 1, 2, 3]);
  });

  it('names what is wrong before anything is sent', () => {
    const codes = (r: any, cp = 3, w = 2) => rolloutProblems({ ...DEFAULT_ROLLOUT, ...r }, cp, w).map((p) => `${ p.field }:${ p.code }`);

    expect(codes({})).toStrictEqual([]);
    expect(codes({ workerConcurrency: 2 })).toStrictEqual([]);
    expect(codes({ controlPlaneConcurrency: 2 })).toStrictEqual(['controlPlaneConcurrency:quorum']);
    expect(codes({ controlPlaneConcurrency: 2 }, 5)).toStrictEqual([]);
    expect(codes({ workerConcurrency: 3 })).toStrictEqual(['workerConcurrency:moreThanWorkers']);
    expect(codes({ workerConcurrency: 0 })).toStrictEqual(['workerConcurrency:notANumber']);
    expect(codes({ workerConcurrency: 1.5 })).toStrictEqual(['workerConcurrency:notANumber']);
    expect(codes({ drainTimeoutMinutes: 0 })).toStrictEqual(['drainTimeoutMinutes:range']);
    expect(codes({ drainTimeoutMinutes: 361 })).toStrictEqual(['drainTimeoutMinutes:range']);
    // Node counts not known: only what needs no count is checked
    expect(codes({ workerConcurrency: 9, controlPlaneConcurrency: 9 }, 0, 0)).toStrictEqual([]);
    expect(rolloutProblems({ ...DEFAULT_ROLLOUT, controlPlaneConcurrency: 2 }, 3, 2)[0].params).toStrictEqual({ count: 3, max: 1 });
  });
});

describe('upgradeFailure (J-UPGRADE-06)', () => {
  const release = (conditions: any[], extra: any = {}) => ({
    metadata: { generation: 2, annotations: extra.annotations || {} },
    spec:     { version: '1.37.2-32.1-e3p.3' },
    status:   {
      observedGeneration: 2, version: '1.37.2-31.2-e3p.3', conditions, progress: extra.progress
    },
  });
  const done = (type: string) => ({
    type, status: 'True', reason: 'Succeeded', message: ''
  });

  it('says nothing for a running or an applied upgrade', () => {
    expect(upgradeFailure(null).failed).toBe(false);
    expect(upgradeFailure(release([done('LCMUpgraded'), {
      type: 'OSUpgraded', status: 'False', reason: 'InProgress', message: 'Plan elemental-os-worker-16-1 is currently applying on: [w1]'
    }]))).toMatchObject({
      failed: false, retrying: false, gaveUp: false
    });
  });

  it('shows a retry in progress as the Lifecycle Manager still trying: no action needed', () => {
    const f = upgradeFailure(release([done('LCMUpgraded'), {
      type: 'OSUpgraded', status: 'False', reason: 'InProgress', message: 'Retry 1 of 3 in progress after: Plan elemental-os-worker-16-1 failed: Job has reached the specified backoff limit. Still cordoned: w1'
    }], { progress: { percent: 40, failedNodes: ['w1'] } }));

    expect(f).toMatchObject({
      failed: false, retrying: true, gaveUp: false, phases: ['OSUpgraded'], nodes: ['w1']
    });
    expect(f.message).toContain('Still cordoned: w1');
  });

  it('shows a failure that waits for its retry with phase, node and reason', () => {
    const f = upgradeFailure(release([done('LCMUpgraded'), {
      type: 'OSUpgraded', status: 'False', reason: 'Failed', message: 'Plan elemental-os-worker-16-1 failed: Job was active longer than specified deadline. Still cordoned: w1. Retry 1 of 3 follows once the failed job has been removed'
    }], { progress: { percent: 40, failedNodes: ['w1'] } }));

    expect(f).toMatchObject({
      failed: true, retrying: true, gaveUp: false, phases: ['OSUpgraded'], nodes: ['w1']
    });
  });

  it('knows when the Lifecycle Manager gave up: only then is a retry the user\'s to ask for', () => {
    const conds = [done('LCMUpgraded'), {
      type: 'KubernetesUpgraded', status: 'False', reason: 'Failed', message: 'Plan elemental-kubernetes-worker failed: boom. Still cordoned: w2. Giving up after 3 retries'
    }];
    const f = upgradeFailure(release(conds, { progress: { percent: 70, failedNodes: ['w2'] } }));

    expect(f).toMatchObject({
      failed: true, retrying: false, gaveUp: true, phases: ['KubernetesUpgraded'], nodes: ['w2'], retryRequested: ''
    });
    expect(upgradeFailure(release(conds, { annotations: { [RETRY_ANNOTATION]: '2026-12-07T05:00:00Z' } })).retryRequested).toBe('2026-12-07T05:00:00Z');
  });

  it('names a failed pre-flight and a failed chart phase as phases too, and ignores a status of the spec before', () => {
    expect(upgradeFailure(release([{
      type: 'PreflightPassed', status: 'False', reason: 'Failed', message: 'The upgrade does not start: RegistryReachable: no route to host'
    }])).phases).toStrictEqual(['PreflightPassed']);
    expect(upgradeFailure(release([{
      type: 'HelmChartsUpgraded', status: 'False', reason: 'Failed', message: 'chart metallb: upgrade failed'
    }])).phases).toStrictEqual(['HelmChartsUpgraded']);
    const stale = release([{
      type: 'OSUpgraded', status: 'False', reason: 'Failed', message: 'x. Giving up after 3 retries'
    }]);

    stale.metadata.generation = 3;
    expect(upgradeFailure(stale).failed).toBe(false);
  });

  it('asks for a retry with one annotation and nothing else', () => {
    expect(retryPatch(new Date('2026-12-07T05:00:00.123Z'))).toStrictEqual({ metadata: { annotations: { 'lifecycle.suse.com/retry-requested': '2026-12-07T05:00:00Z' } } });
  });
});

// 0.7.9 (C3b): what the lab found with 0.7.7 (reports/L2.md, findings 1 and 2).
describe('a webhook refusal is not a missing right (L2 finding 1)', () => {
  const refusal = 'admission webhook "vrelease-v1alpha1.kb.io" denied the request: release 1.37.2-30.1-e3p.9 is not a valid upgrade for this cluster: release 1.37.2-30.1-e3p.9 is withdrawn by its publisher and can not be applied: Defective: a refused chart value is never reported';
  const rbac = 'releases.lifecycle.suse.com is forbidden: User "u-abcde" cannot create resource "releases" in API group "lifecycle.suse.com" in the namespace "elemental-system"';

  it('tells the two HTTP 403 answers apart by their text', () => {
    expect(isWebhookRefusal(refusal)).toBe(true);
    expect(isWebhookRefusal(rbac)).toBe(false);
    expect(isMissingRight(403, refusal)).toBe(false);
    expect(isMissingRight(403, rbac)).toBe(true);
    expect(isMissingRight(403, '')).toBe(true);
    expect(isMissingRight(400, rbac)).toBe(false);
  });

  it('shows the webhook\'s reason without the API server\'s preamble, and any other text as it is', () => {
    expect(refusalReason(refusal)).toBe('release 1.37.2-30.1-e3p.9 is not a valid upgrade for this cluster: release 1.37.2-30.1-e3p.9 is withdrawn by its publisher and can not be applied: Defective: a refused chart value is never reported');
    expect(refusalReason(rbac)).toBe(rbac);
    expect(refusalReason('')).toBe('');
    expect(refusalReason('admission webhook "x" denied the request: ')).toBe('admission webhook "x" denied the request: ');
  });
});

describe('targetFor: a typed bare version (L2 finding 2)', () => {
  const cat = (version: string, registry = '192.0.2.5:5000/e3p/rke2-manifest', extra: any = {}) => ({
    registry, version, source: 'catalog' as const, ...extra
  });

  it('takes the repository of the cluster\'s Release, else the one the cluster was created from', () => {
    expect(targetFor('1.37.2-32.1-e3p.2', 'reg/a/rke2-manifest', 'reg/b/rke2-manifest', [])).toStrictEqual({ registry: 'reg/a/rke2-manifest', version: '1.37.2-32.1-e3p.2' });
    expect(targetFor('1.37.2-32.1-e3p.2', '', 'reg/b/rke2-manifest', [])).toStrictEqual({ registry: 'reg/b/rke2-manifest', version: '1.37.2-32.1-e3p.2' });
  });

  it('on a cluster with no Release and no recorded origin takes the catalog entry of that version, withdrawn or not, so that the withdrawn check is reached', () => {
    const known = [cat('1.37.2-32.1-e3p.2'), cat('1.37.2-30.1-e3p.9', '192.0.2.5:5000/e3p/rke2-manifest', { withdrawn: true, withdrawnReason: 'Defective' }), cat('2.0.0', 'reg/other/solution-manifest')];

    expect(targetFor('1.37.2-30.1-e3p.9', '', '', known)).toStrictEqual({ registry: '192.0.2.5:5000/e3p/rke2-manifest', version: '1.37.2-30.1-e3p.9' });
  });

  it('takes the one repository every known release shares for a version the catalog does not list', () => {
    expect(targetFor('9.9.9', '', '', [cat('1.0.0'), cat('1.1.0', 'oci://192.0.2.5:5000/e3p/rke2-manifest/')])).toStrictEqual({ registry: '192.0.2.5:5000/e3p/rke2-manifest', version: '9.9.9' });
  });

  it('asks for the whole reference when the repository cannot be decided', () => {
    expect(targetFor('9.9.9', '', '', [cat('1.0.0'), cat('2.0.0', 'reg/other/solution-manifest')])).toBeNull();
    expect(targetFor('1.0.0', '', '', [cat('1.0.0'), cat('1.0.0', 'reg/mirror/rke2-manifest')])).toBeNull();
    expect(targetFor('1.0.0', '', '', [])).toBeNull();
    expect(targetFor('  ', 'reg/a', '', [])).toBeNull();
  });

  it('takes a whole reference as it is, whatever is known', () => {
    expect(targetFor('reg/x/rke2-manifest:1.2.3', 'reg/a/rke2-manifest', '', [])).toStrictEqual({ registry: 'reg/x/rke2-manifest', version: '1.2.3' });
  });
});

// 0.7.10 (C3c): what the first full lab run found (reports/RUNB.md, findings 2 and 3).
describe('a pre-flight check without a verdict, and machines that catch up', () => {
  const release = (status: any) => ({
    metadata: { generation: 2 },
    spec:     { version: '1.37.2-32.1-e3p.3' },
    status:   {
      observedGeneration: 2, version: '1.37.2-31.2-e3p.3', ...status
    }
  });

  it('shows a pending check as waiting, not as blocked', () => {
    const pf = clusterPreflight(release({
      preflight: {
        version: '1.37.2-32.1-e3p.3',
        passed:  false,
        pending: true,
        checks:  [
          {
            name: 'UpgradePath', state: 'Passed', message: 'ok'
          },
          {
            name: 'NodeDiskSpace', state: 'Pending', message: 'node cp1 has 7.5 GiB free on its filesystem: a second reading at least 20s later has to agree'
          },
        ]
      },
      conditions: [{
        type: 'PreflightPassed', status: 'False', reason: 'Pending', message: 'The upgrade has not started yet, a check has no verdict'
      }],
    }));

    expect(pf).toMatchObject({
      present: true, passed: false, blocked: false, pending: true
    });
    expect(pf.checks[1].state).toBe('Pending');
  });

  it('a failed check beside a pending one is blocked, not pending', () => {
    const pf = clusterPreflight(release({
      preflight: {
        version: '1.37.2-32.1-e3p.3',
        passed:  false,
        checks:  [{
          name: 'RegistryReachable', state: 'Failed', message: 'x'
        }, {
          name: 'NodeDiskSpace', state: 'Pending', message: 'y'
        }]
      }
    }));

    expect(pf).toMatchObject({ blocked: true, pending: false });
  });

  it('reports machines that are brought to an applied release as catching up, with the upgrade still applied', () => {
    const r = {
      metadata: { generation: 2 },
      spec:     { version: '1.37.2-32.1-e3p.3' },
      status:   {
        observedGeneration: 2,
        version:            '1.37.2-32.1-e3p.3',
        conditions:         [{
          type: 'Applied', status: 'True', reason: 'Succeeded'
        }],
        progress: {
          percent: 100, nodesUpgraded: 5, nodesTotal: 5, phase: 'Done'
        },
        catchUp: {
          nodes: ['md-0-x'], message: 'OS: Plan elemental-os-worker-16-1 is currently applying on: [md-0-x]', since: '2026-12-07T15:00:00Z'
        },
      }
    };

    expect(catchUp(r)).toStrictEqual({
      present: true, nodes: ['md-0-x'], message: 'OS: Plan elemental-os-worker-16-1 is currently applying on: [md-0-x]', failed: false, since: '2026-12-07T15:00:00Z'
    });
    expect(upgradeState(r)).toBe('applied');
    expect(releaseProgress(r).percent).toBe(100);
    expect(catchUp({ ...r, status: { ...r.status, catchUp: undefined } }).present).toBe(false);
    expect(catchUp(null).present).toBe(false);
  });
});

// 0.7.11 (C3e): findings 2, 8 and 10 of the second full lab run (reports/RUND.md).
describe('what the second full lab run found', () => {
  const waiting = (applied: string, checks: any[], extra: any = {}) => ({
    metadata: { name: 'c1', generation: 2 },
    spec:     {
      version: '1.37.2-32.1-e3p.5', registry: 'reg.example/e3p/rke2-manifest', workerConcurrency: 2
    },
    status: {
      observedGeneration: 2,
      version:            applied,
      conditions:         [{
        type: 'Applied', status: 'False', reason: 'InProgress'
      }, {
        type: 'PreflightPassed', status: 'False', reason: 'Pending'
      }],
      preflight: {
        version: '1.37.2-32.1-e3p.5', passed: false, checks
      },
      ...extra,
    }
  });
  const pending = [{
    name: 'NodeDiskSpace', state: 'Pending', message: 'a second reading has to agree'
  }];
  const failed = [{
    name: 'NodeDiskSpace', state: 'Failed', message: 'node cp1 has 4.4 GiB free'
  }];

  it('gives up an upgrade that waits before its start by setting the applied release again', () => {
    for (const checks of [pending, failed]) {
      expect(giveUp(waiting('1.37.2-31.2-e3p.5', checks))).toStrictEqual({
        how: 'setApplied', target: '1.37.2-32.1-e3p.5', applied: '1.37.2-31.2-e3p.5', patch: { spec: { version: '1.37.2-31.2-e3p.5', registry: 'reg.example/e3p/rke2-manifest' } }
      });
    }
  });

  it('sets the repository the applied release came from when the catalog knows it', () => {
    const known: any[] = [
      {
        version: '1.37.2-31.2-e3p.5', registry: 'other.example/releases', source: 'catalog'
      },
      {
        version: '1.37.2-32.1-e3p.5', registry: 'reg.example/e3p/rke2-manifest', source: 'catalog'
      },
    ];

    expect(giveUp(waiting('1.37.2-31.2-e3p.5', failed), known).patch).toStrictEqual({ spec: { version: '1.37.2-31.2-e3p.5', registry: 'other.example/releases' } });
    known.push({
      version: '1.37.2-31.2-e3p.5', registry: 'reg.example/e3p/rke2-manifest', source: 'catalog'
    });
    expect(giveUp(waiting('1.37.2-31.2-e3p.5', failed), known).patch.spec.registry).toBe('reg.example/e3p/rke2-manifest');
  });

  it('deletes the first Release of a cluster, which has nothing to go back to', () => {
    expect(giveUp(waiting('', pending))).toMatchObject({ how: 'delete', target: '1.37.2-32.1-e3p.5' });
    expect(giveUp(waiting('', pending)).patch).toBeUndefined();
  });

  it('offers nothing once the checks have passed, for an applied release, and without a Release', () => {
    const started = waiting('1.37.2-31.2-e3p.5', [{
      name: 'NodeDiskSpace', state: 'Passed', message: 'ok'
    }]);

    started.status.preflight.passed = true;
    expect(giveUp(started).how).toBe('');
    expect(giveUp(null).how).toBe('');
    expect(giveUp({
      metadata: { generation: 1 },
      spec:     { version: '1.0.0' },
      status:   {
        observedGeneration: 1,
        version:            '1.0.0',
        conditions:         [{
          type: 'Applied', status: 'True', reason: 'Succeeded'
        }]
      }
    }).how).toBe('');
    // The checks of another generation say nothing about this one
    expect(giveUp({ ...waiting('1.0.0', failed), metadata: { generation: 3 } }).how).toBe('');
  });

  it('lists the attempts that ended without success, the newest first', () => {
    const r = {
      metadata: { generation: 2 },
      spec:     { version: '1.37.2-32.1-e3p.5' },
      status:   {
        observedGeneration: 2,
        failedAttempts:     [
          {
            node: 'cp-5cwzq', plan: 'elemental-os-control-plane-16-1', pod: 'apply-a', container: 'upgrade', exitCode: 137, reason: 'ContainerStatusUnknown', message: 'The container could not be located when the pod was terminated', at: '2026-12-08T22:45:12Z'
          },
          {
            node: 'cp-4hppz', plan: 'elemental-os-control-plane-16-1', pod: 'apply-b', reason: 'NodeLost', at: '2026-12-09T00:24:33Z'
          },
          { pod: 'no-node' },
        ]
      }
    };

    expect(failedAttempts(r)).toStrictEqual([
      {
        node: 'cp-4hppz', plan: 'elemental-os-control-plane-16-1', pod: 'apply-b', container: '', exitCode: null, reason: 'NodeLost', message: '', at: '2026-12-09T00:24:33Z'
      },
      {
        node: 'cp-5cwzq', plan: 'elemental-os-control-plane-16-1', pod: 'apply-a', container: 'upgrade', exitCode: 137, reason: 'ContainerStatusUnknown', message: 'The container could not be located when the pod was terminated', at: '2026-12-08T22:45:12Z'
      },
    ]);
    expect(failedAttempts({ ...r, metadata: { generation: 3 } })).toStrictEqual([]);
    expect(failedAttempts(null)).toStrictEqual([]);
    // After a clean upgrade the field is ABSENT, not an empty list (the controller's list is omitempty; lab run L11c):
    // absent, null and empty all mean that no attempt failed.
    const clean = { metadata: { generation: 2 }, status: { observedGeneration: 2, version: '1.37.2-32.1-e3p.7' } };

    expect(failedAttempts(clean)).toStrictEqual([]);
    expect(failedAttempts({ ...clean, status: { ...clean.status, failedAttempts: null } })).toStrictEqual([]);
    expect(failedAttempts({ ...clean, status: { ...clean.status, failedAttempts: [] } })).toStrictEqual([]);
  });

  it('lowers options taken over from the last upgrade to what the cluster has now', () => {
    const last = {
      ...DEFAULT_ROLLOUT, workerConcurrency: 2, controlPlaneConcurrency: 1
    };

    expect(fitRollout(last, 3, 1)).toStrictEqual({
      rollout: { ...last, workerConcurrency: 1 },
      lowered: [{
        field: 'workerConcurrency', from: 2, to: 1
      }]
    });
    expect(rolloutProblems(fitRollout(last, 3, 1).rollout, 3, 1)).toStrictEqual([]);
    expect(fitRollout(last, 3, 2).lowered).toStrictEqual([]);
    // Node counts not known: nothing is changed
    expect(fitRollout(last, 0, 0)).toStrictEqual({ rollout: last, lowered: [] });
    // A control plane that shrank from five to three
    expect(fitRollout({ ...last, controlPlaneConcurrency: 2 }, 3, 2).lowered).toStrictEqual([{
      field: 'controlPlaneConcurrency', from: 2, to: 1
    }]);
  });

  it('says that machines are catching up, not that Rancher is setting up the cluster', () => {
    const ready = {
      wantedChart: '110.0.0',
      app:         {
        metadata: { labels: { 'catalog.cattle.io/cluster-repo-name': 'rancher-charts' } }, spec: { chart: { metadata: { version: '110.0.0' } } }, status: { summary: { state: 'deployed' } }
      },
      deployment: {
        metadata: { generation: 1 },
        spec:     { replicas: 1, template: { spec: { containers: [{ image: 'suc:1' }] } } },
        status:   {
          observedGeneration: 1, updatedReplicas: 1, availableReplicas: 1, replicas: 1
        }
      },
      plans: [{ metadata: { name: 'elemental-os-worker-16-1' }, status: { applying: ['md-0-x'], conditions: [{ type: 'Complete', status: 'False' }] } }],
    };
    const during = upgradeReadiness({
      ...ready,
      catchUp: {
        present: true, nodes: ['md-0-x'], message: 'OS: Plan elemental-os-worker-16-1 is currently applying on: [md-0-x]', failed: false, since: ''
      }
    });

    expect(during.state).toBe('waiting');
    expect(during.because).toBe('catchUp');
    expect(during.checks.find((c) => c.key === 'plans')).toMatchObject({
      passed: false, code: 'catchUp', params: { nodes: 'md-0-x', nodeCount: 1 }
    });

    // The same open plan of the Lifecycle Manager without a catch-up was called Rancher's set-up until 0.7.22; L54 showed it
    // on a created cluster whose upgrade had stopped at a fallback. It is the stopped upgrade (C59). A plan of Rancher's
    // is still the set-up.
    const stopped = upgradeReadiness(ready);

    expect(stopped.because).toBe('upgrade');
    expect(stopped.checks.find((c) => c.key === 'plans')?.code).toBe('lcmOpen');
    const setup = upgradeReadiness({ ...ready, plans: [...ready.plans, { metadata: { name: 'system-agent-upgrader' }, status: { applying: ['md-0-x'] } }] });

    expect(setup.because).toBe('setup');
    expect(setup.checks.find((c) => c.key === 'plans')?.code).toBe('applying');

    // Something else is in the way as well: the reason stays the set-up
    expect(upgradeReadiness({
      ...ready, deployment: null, catchUp: catchUp({ metadata: { generation: 1 }, status: { observedGeneration: 1, catchUp: { nodes: ['a'], message: 'm' } } })
    }).because).toBe('setup');
    // Ready: no reason
    expect(upgradeReadiness({ ...ready, plans: [] }).because).toBeUndefined();
  });
});
