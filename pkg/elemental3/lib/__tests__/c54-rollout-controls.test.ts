/**
 * C54 (J-UPGRADE-04, J-UPGRADE-09, J-MANAGE-08): drain every node, the skipped-minor filter of the picker, and chart
 * values in three interactions on the cluster page (tab, type, Apply) with the difference and the dry run inline.
 */
import * as fs from 'fs';
import * as path from 'path';
import { currentKubernetes, notOfferedGroups } from '../catalog';
import { VALUES_CHECK_DELAY_MS, valuesApplyState } from '../components';
import {
  DEFAULT_ROLLOUT, ReleaseOption, buildRelease, kubernetesMinor, offeredReleases, rolloutOf, rolloutSpec, skipsMinor
} from '../release';

const REPO = 'registry.example/e3p/rke2-manifest';
const option = (version: string, kubernetes: string, extra: Partial<ReleaseOption> = {}): ReleaseOption => ({
  registry: REPO, version, source: 'catalog', lineage: 'suse-core', kubernetes, ...extra
});

describe('drain every node (Release field drainEveryNode, Lifecycle Manager 0.3.1-e3p.21)', () => {
  const target = { registry: REPO, version: '1.37.2-42.1-e3p.6' };

  it('is written only with drain on, and left out by default', () => {
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, drainEveryNode: true })).toStrictEqual({ drainEveryNode: true });
    expect(rolloutSpec({
      ...DEFAULT_ROLLOUT, drain: false, drainEveryNode: true
    })).toStrictEqual({ disableDrain: true });
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT })).toStrictEqual({});
    expect(buildRelease('c1', target, undefined, {
      ...DEFAULT_ROLLOUT, drainEveryNode: true, workerConcurrency: 2
    }).spec).toStrictEqual({
      version: target.version, registry: target.registry, workerConcurrency: 2, drainEveryNode: true
    });
  });

  it('is removed with null when the existing Release has it and the user turned it off', () => {
    const existing = {
      metadata: { name: 'r', namespace: 'elemental-system' },
      spec:     {
        version: '1', registry: REPO, drainEveryNode: true
      }
    };

    expect(rolloutSpec({ ...DEFAULT_ROLLOUT }, existing)).toStrictEqual({ drainEveryNode: null });
    expect(rolloutSpec({ ...DEFAULT_ROLLOUT, drain: false }, existing)).toStrictEqual({ disableDrain: true, drainEveryNode: null });
  });

  it('is read back from a Release, and not from one that also disables the drain', () => {
    expect(rolloutOf({ spec: { drainEveryNode: true } })).toStrictEqual({ ...DEFAULT_ROLLOUT, drainEveryNode: true });
    expect(rolloutOf({ spec: { drainEveryNode: true, disableDrain: true } }).drainEveryNode).toBeUndefined();
    expect(rolloutOf({ spec: {} })).toStrictEqual(DEFAULT_ROLLOUT);
  });
});

describe('the picker does not offer a release that skips a Kubernetes minor version', () => {
  it('reads the minor of a Kubernetes version', () => {
    expect(kubernetesMinor('v1.37.2+rke2r1')).toStrictEqual([1, 37]);
    expect(kubernetesMinor('1.39.0')).toStrictEqual([1, 39]);
    expect(kubernetesMinor('')).toBeNull();
    expect(kubernetesMinor(undefined)).toBeNull();
    expect(kubernetesMinor('latest')).toBeNull();
  });

  it('skips when the target is more than one minor ahead, of the same major; unknown versions skip nothing', () => {
    expect(skipsMinor('v1.39.0+rke2r1', 'v1.37.2+rke2r1')).toBe(true);
    expect(skipsMinor('v1.38.0+rke2r1', 'v1.37.2+rke2r1')).toBe(false);
    expect(skipsMinor('v1.37.9+rke2r1', 'v1.37.2+rke2r1')).toBe(false);
    expect(skipsMinor('v2.1.0', 'v1.37.2')).toBe(false);
    expect(skipsMinor('', 'v1.37.2')).toBe(false);
    expect(skipsMinor('v1.39.0', '')).toBe(false);
  });

  it('blocks the test catalog entries of RUN-F: the skipped minor and the other line, never offered', () => {
    const current = { registry: REPO, version: '1.37.2-42.1-e3p.5' };
    const known = [
      option('1.37.2-42.1-e3p.5', 'v1.37.2+rke2r1'),
      option('1.37.2-42.1-e3p.6', 'v1.37.2+rke2r1'),
      option('1.38.0-1.1-e3p.1', 'v1.38.0+rke2r1'),
      option('1.39.0-1.1-fixture-skipped-minor', 'v1.39.0+rke2r1'),
      option('1.37.2-99.1-fixture-other-line', 'v1.37.2+rke2r1', { lineage: 'e3p-test-fixture-other-line' }),
    ];
    const out = offeredReleases(known, current, 'suse-core', 'v1.37.2+rke2r1');
    const blocked = Object.fromEntries(out.map((o) => [o.version, o.blocked || 'offered']));

    expect(blocked).toStrictEqual({
      '1.39.0-1.1-fixture-skipped-minor': 'skippedMinor',
      '1.38.0-1.1-e3p.1':                 'offered',
      '1.37.2-99.1-fixture-other-line':   'otherLineage',
      '1.37.2-42.1-e3p.6':                'offered',
      '1.37.2-42.1-e3p.5':                'notNewer',
    });
    // Without a known Kubernetes version of the cluster the filter does not guess
    expect(offeredReleases(known, current, 'suse-core').find((o) => o.version.startsWith('1.39'))?.blocked).toBe('');
  });

  it('names the skipped-minor group right after the withdrawn ones', () => {
    const current = { registry: REPO, version: '1.37.2-42.1-e3p.5' };
    const known = [option('1.39.0-1.1', 'v1.39.0+rke2r1'), option('1.37.2-41.1', 'v1.37.2+rke2r1'), option('1.37.2-43.1', 'v1.37.2+rke2r1', { withdrawn: true })];
    const groups = notOfferedGroups(offeredReleases(known, current, 'suse-core', 'v1.37.2+rke2r1'), current.version);

    expect(groups.map((g) => g.blocked)).toStrictEqual(['withdrawn', 'skippedMinor', 'notNewer']);
  });

  it('looks up the Kubernetes version of the current release in the catalog', () => {
    const known = [option('1.37.2-42.1-e3p.5', 'v1.37.2+rke2r1'), option('1.37.2-42.1-e3p.5', 'v1.37.9+rke2r1', { registry: 'other.example/rke2-manifest' })];

    expect(currentKubernetes({ registry: `oci://${ REPO }`, version: '1.37.2-42.1-e3p.5' }, known)).toBe('v1.37.2+rke2r1');
    expect(currentKubernetes({ registry: 'third.example/rke2-manifest', version: '1.37.2-42.1-e3p.5' }, known)).toBe('v1.37.2+rke2r1');
    expect(currentKubernetes({ registry: REPO, version: '9.9.9' }, known)).toBe('');
    expect(currentKubernetes(null, known)).toBe('');
  });
});

describe('chart values: Apply only after the dry run accepted exactly the text in the field', () => {
  const base = {
    changed: true, invalid: false, text: 'a: 1\n', checkedText: 'a: 1\n', checking: false, refusal: ''
  };

  it('walks the states of one change', () => {
    expect(valuesApplyState({ ...base, changed: false })).toBe('unchanged');
    expect(valuesApplyState({ ...base, invalid: true })).toBe('invalid');
    expect(valuesApplyState({ ...base, checkedText: null })).toBe('checking');
    expect(valuesApplyState({ ...base, checking: true })).toBe('checking');
    expect(valuesApplyState({ ...base, refusal: 'denied by the webhook' })).toBe('refused');
    expect(valuesApplyState(base)).toBe('ready');
  });

  it('a keystroke after the dry run makes its verdict void, an accepted one as well as a refusal', () => {
    expect(valuesApplyState({ ...base, text: 'a: 2\n' })).toBe('checking');
    expect(valuesApplyState({
      ...base, text: 'a: 2\n', refusal: 'x'
    })).toBe('checking');
  });

  it('invalid text wins over everything, even a stale acceptance', () => {
    expect(valuesApplyState({
      ...base, invalid: true, changed: false
    })).toBe('invalid');
  });

  it('checks soon after typing stops', () => {
    expect(VALUES_CHECK_DELAY_MS).toBeGreaterThanOrEqual(300);
    expect(VALUES_CHECK_DELAY_MS).toBeLessThanOrEqual(1500);
  });
});

describe('the cluster page: tab, type, Apply (three interactions), the difference and the dry run inline', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterDetail.vue'), 'utf8');
  const tab = page.slice(page.indexOf('name="components"'), page.indexOf('</Tab>', page.indexOf('name="components"')));

  it('has no Edit values or Review change button any more', () => {
    expect(tab).not.toContain('elemental3-component-edit');
    expect(tab).not.toContain('elemental3-component-review');
    expect(page).not.toContain('reviewValues');
  });

  it('types into the row of the chart, and the row carries Apply', () => {
    const row = tab.slice(tab.indexOf('data-testid="elemental3-component"'), tab.indexOf('data-testid="elemental3-component-form"'));

    expect(row).toContain('data-testid="elemental3-component-values"');
    expect(row).toContain('@input="typeValues(c, $event.target.value)"');
    expect(row).toContain('data-testid="elemental3-component-apply"');
    expect(row).toContain(":disabled=\"valuesState !== 'ready'");
  });

  it('shows the difference and the dry run verdict under the row, on the same page', () => {
    const form = tab.slice(tab.indexOf('data-testid="elemental3-component-form"'));

    expect(form).toContain('data-testid="elemental3-component-diff"');
    expect(form).toContain('data-testid="elemental3-component-state"');
    expect(form).toContain('data-testid="elemental3-component-refused"');
  });

  it('offers drain every node next to drain on or off', () => {
    expect(page).toContain('data-testid="elemental3-rollout-drain-every-node"');
    expect(page).toContain('v-model="rollout.drainEveryNode"');
  });
});
