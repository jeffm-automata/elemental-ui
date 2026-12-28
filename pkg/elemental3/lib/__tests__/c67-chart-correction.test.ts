/**
 * C67: after an upgrade to a new release failed because a chart refuses its values (L69: cert-manager replicaCount "2"
 * against the chart's schema), the Chart values tab lets the user correct the values, and the upgrade goes on with them.
 * The rule follows the Lifecycle Manager 0.3.1-e3p.36: its webhook takes a change of the Release when Applied is absent,
 * True or Failed (validateNoUpgradeInProgress), and from e3p.36 on a chart that refuses its values in an upgrade is
 * reported failed after two attempts (helm.go failedAttemptsReported). Before e3p.36 the phase stays in progress.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  APPLICATION_PHASES, CHART_REPORT_LCM, chartFailure, chartWaitWithoutReport, componentConfigPatch, configureBlock, failedChartName, lcmReportsChartFailure
} from '../components';
import { upgradeFailure, upgradeState } from '../release';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const l10n: any = (yaml.load(read('l10n', 'en-us.yaml')) as any).elemental3;
const page = read('pages', 'ClusterDetail.vue');

/**
 * The part of ICU message syntax these texts use: {name} and {name, select, a {...} other {...}}, nested. (intl-messageformat
 * is an ES module that this jest set-up does not transform.)
 */
function format(msg: string, args: Record<string, any>): string {
  let out = '';
  let i = 0;

  while (i < msg.length) {
    if (msg[i] !== '{') {
      out += msg[i++];
      continue;
    }
    // The argument from { to its matching }
    let depth = 0;
    let j = i;

    for (; j < msg.length; j++) {
      depth += msg[j] === '{' ? 1 : (msg[j] === '}' ? -1 : 0);
      if (depth === 0) {
        break;
      }
    }
    const body = msg.slice(i + 1, j);
    const m = /^\s*(\w+)\s*,\s*select\s*,(.*)$/s.exec(body);

    if (!m) {
      out += body.trim() in args ? String(args[body.trim()]) : `{${ body }}`;
    } else {
      const cases: Record<string, string> = {};
      const re = /\s*(\w+)\s*\{/g;
      let rest = m[2];

      while (rest.trim()) {
        re.lastIndex = 0;
        const k = re.exec(rest);

        if (!k) {
          break;
        }
        let d = 1;
        let e = k.index + k[0].length;

        for (; e < rest.length && d > 0; e++) {
          d += rest[e] === '{' ? 1 : (rest[e] === '}' ? -1 : 0);
        }
        cases[k[1]] = rest.slice(k.index + k[0].length, e - 1);
        rest = rest.slice(e);
      }
      out += format(cases[String(args[m[1]])] ?? cases.other ?? '', args);
    }
    i = j + 1;
  }

  return out;
}

const FROM = '1.37.2-42.1-e3p.30';
const TO = '1.37.2-42.1-e3p.31';
// The message L69 read at 05:48:16 (cut): the chart named first, then the attempts and Helm's last error
const HELM_ERROR = 'Chart cert-manager upgrade failed: 2 attempts of the Helm job have failed: Error: UPGRADE FAILED: values don\'t meet the specifications of the schema(s) in the following chart(s): cert-manager: - at \'/replicaCount\': got string, want number';

type C = [string, string, string?];
const conditions = (c: { [type: string]: C }) => Object.keys(c).map((type) => ({
  type, status: c[type][0], reason: c[type][1], message: c[type][2] || ''
}));
const release = (conds: { [type: string]: C }, over: { spec?: any; status?: any; generation?: number } = {}) => ({
  metadata: {
    name: 'e3p-l69-c1', namespace: 'elemental-system', generation: over.generation || 3
  },
  spec: {
    version: TO, registry: 'reg/e3p/rke2-manifest', componentConfiguration: { helm: [{ chart: 'cert-manager', values: { replicaCount: '2' } }] }, ...(over.spec || {})
  },
  status: {
    version: FROM, observedGeneration: 3, conditions: conditions(conds), ...(over.status || {})
  },
});
const done: { [type: string]: C } = {
  ManifestResolved:           ['True', 'Succeeded'],
  LCMUpgraded:                ['True', 'Succeeded'],
  PriorityHelmChartsUpgraded: ['True', 'Skipped'],
  OSUpgraded:                 ['True', 'Succeeded', 'All nodes upgraded successfully'],
  KubernetesUpgraded:         ['True', 'Succeeded', 'All nodes upgraded successfully'],
};
// L69 05:48:16: HelmChartsUpgraded=False/Failed, Applied=False/Failed
const l69 = release({
  ...done, HelmChartsUpgraded: ['False', 'Failed', HELM_ERROR], Applied: ['False', 'Failed', 'HelmChartsUpgraded failed']
});

describe('the chart a failure names', () => {
  it('reads the three messages of the helm reconciler', () => {
    expect(failedChartName(HELM_ERROR)).toBe('cert-manager');
    expect(failedChartName('Chart metallb upgrade failed')).toBe('metallb');
    expect(failedChartName('Failed to upgrade chart "rancher-turtles": 2 attempts of the Helm job have failed')).toBe('rancher-turtles');
    expect(failedChartName('Failed to reconcile chart endpoint-copier-operator: getting HelmChart: timeout')).toBe('endpoint-copier-operator');
  });

  it('names none for any other text', () => {
    expect(failedChartName('Helm charts in progress (0/1 completed, 2 skipped)')).toBe('');
    expect(failedChartName('')).toBe('');
    expect(failedChartName(undefined as any)).toBe('');
  });
});

describe('when a failed upgrade is corrected through the chart values (the rule)', () => {
  it('is so for the L69 state: an upgrade to a new release that failed in Applications on cert-manager', () => {
    expect(chartFailure(l69)).toStrictEqual({
      phase: 'HelmChartsUpgraded', chart: 'cert-manager', message: HELM_ERROR, upgrade: true
    });
    expect(configureBlock(l69)).toBe('');
    expect(upgradeState(l69)).toBe('failed');
  });

  it('is so for the phase of the applications needed first as well', () => {
    const r = release({
      ManifestResolved: ['True', 'Succeeded'], LCMUpgraded: ['True', 'Succeeded'], PriorityHelmChartsUpgraded: ['False', 'Failed', 'Chart metallb upgrade failed: x'], Applied: ['False', 'Failed']
    });

    expect(chartFailure(r)?.phase).toBe('PriorityHelmChartsUpgraded');
    expect(chartFailure(r)?.chart).toBe('metallb');
    expect(configureBlock(r)).toBe('');
    expect(APPLICATION_PHASES).toStrictEqual(['PriorityHelmChartsUpgraded', 'HelmChartsUpgraded']);
  });

  it('is not so while the chart phase is in progress: the webhook refuses ("cannot edit while upgrade is in InProgress state")', () => {
    const r = release({
      ...done, HelmChartsUpgraded: ['False', 'InProgress', 'Helm charts in progress (0/1 completed, 2 skipped)'], Applied: ['False', 'InProgress']
    });

    expect(chartFailure(r)).toBeNull();
    expect(configureBlock(r)).toBe('upgradeRunning');
  });

  it('is not so when the chart failed but Applied is not Failed yet: the webhook would refuse', () => {
    const r = release({
      ...done, HelmChartsUpgraded: ['False', 'Failed', HELM_ERROR], Applied: ['False', 'InProgress']
    });

    expect(chartFailure(r)).toBeNull();
    expect(configureBlock(r)).toBe('upgradeFailed');
  });

  it('is not so after a failure in the OS phase: the retry is the action there', () => {
    const os = release({
      ManifestResolved: ['True', 'Succeeded'], LCMUpgraded: ['True', 'Succeeded'], OSUpgraded: ['False', 'Failed', 'Node x fell back from its trial boot'], Applied: ['False', 'Failed']
    });

    expect(chartFailure(os)).toBeNull();
    expect(configureBlock(os)).toBe('upgradeFailed');
    expect(upgradeFailure(os).phases).toStrictEqual(['OSUpgraded']);
  });

  it('is not so when another phase failed besides the chart, nor for the Lifecycle Manager\'s own phase or the checks', () => {
    const both = release({
      ...done, OSUpgraded: ['False', 'Failed', 'x'], HelmChartsUpgraded: ['False', 'Failed', HELM_ERROR], Applied: ['False', 'Failed']
    });
    const lcm = release({
      ManifestResolved: ['True', 'Succeeded'], LCMUpgraded: ['False', 'Failed', 'Chart elemental-lifecycle-manager upgrade failed'], Applied: ['False', 'Failed']
    });
    const checks = release({ PreflightPassed: ['False', 'Failed', 'disk'], Applied: ['False', 'Failed'] });

    [both, lcm, checks].forEach((r) => {
      expect(chartFailure(r)).toBeNull();
      expect(configureBlock(r)).toBe('upgradeFailed');
    });
  });

  it('is not so once the correction is written: the Lifecycle Manager has not seen it yet, then it applies it', () => {
    const written = release({
      ...done, HelmChartsUpgraded: ['False', 'Failed', HELM_ERROR], Applied: ['False', 'Failed']
    }, { generation: 4 });

    expect(chartFailure(written)).toBeNull();
    expect(configureBlock(written)).toBe('upgradeRunning');
    const reapplying = release({
      ...done, HelmChartsUpgraded: ['False', 'InProgress', 'Helm charts in progress'], Applied: ['False', 'InProgress']
    }, { generation: 4, status: { observedGeneration: 4 } });

    expect(configureBlock(reapplying)).toBe('upgradeRunning');
    const appliedAfter = release({
      ...done, HelmChartsUpgraded: ['True', 'Succeeded'], Applied: ['True', 'Succeeded']
    }, { status: { version: TO } });

    expect(configureBlock(appliedAfter)).toBe('');
    expect(chartFailure(appliedAfter)).toBeNull();
  });

  it('is so for the first upgrade of a cluster too (no release applied yet), and stays as it was otherwise', () => {
    const first = release({
      ...done, HelmChartsUpgraded: ['False', 'Failed', HELM_ERROR], Applied: ['False', 'Failed']
    }, { status: { version: '' } });

    expect(configureBlock(first)).toBe('');
    expect(configureBlock(release({ ...done, HelmChartsUpgraded: ['False', 'InProgress'] }, { status: { version: '' } }))).toBe('neverApplied');
    expect(configureBlock(null)).toBe('noRelease');
  });

  it('gives the chart for a change of values alone too (no upgrade): the error goes next to that chart', () => {
    const valuesOnly = release({
      LCMUpgraded: ['True', 'Succeeded'], OSUpgraded: ['True', 'VersionApplied'], KubernetesUpgraded: ['True', 'VersionApplied'], HelmChartsUpgraded: ['False', 'Failed', HELM_ERROR], Applied: ['False', 'Failed']
    }, { status: { version: TO } });

    expect(chartFailure(valuesOnly)).toStrictEqual({
      phase: 'HelmChartsUpgraded', chart: 'cert-manager', message: HELM_ERROR, upgrade: false
    });
    expect(configureBlock(valuesOnly)).toBe('');
  });

  it('writes only the corrected values: the target release and the other settings stay', () => {
    expect(componentConfigPatch(l69, 'cert-manager', { replicaCount: 2 })).toStrictEqual({ spec: { componentConfiguration: { helm: [{ chart: 'cert-manager', values: { replicaCount: 2 } }] } } });
  });
});

describe('the Lifecycle Manager that reports a chart refusing its values in an upgrade', () => {
  it('is 0.3.1-e3p.36 or later of the carried build', () => {
    expect(CHART_REPORT_LCM).toBe('0.3.1-e3p.36');
    expect(lcmReportsChartFailure('0.3.1-e3p.36')).toBe('yes');
    expect(lcmReportsChartFailure('v0.3.1-e3p.40')).toBe('yes');
    expect(lcmReportsChartFailure('0.3.1-e3p.35')).toBe('no');
    expect(lcmReportsChartFailure('0.3.1-e3p.7')).toBe('no');
  });

  it('is not upstream 0.3.1 or older; anything else is not known', () => {
    expect(lcmReportsChartFailure('0.3.1')).toBe('no');
    expect(lcmReportsChartFailure('0.3.0')).toBe('no');
    expect(lcmReportsChartFailure('0.2.5')).toBe('no');
    expect(lcmReportsChartFailure('0.4.0')).toBe('unknown');
    expect(lcmReportsChartFailure('')).toBe('unknown');
    expect(lcmReportsChartFailure('latest')).toBe('unknown');
  });

  it('is named on the page while an upgrade waits in a chart phase on an older one (L68: in progress for 45 min)', () => {
    const l68 = release({
      ...done, HelmChartsUpgraded: ['False', 'InProgress', 'Helm charts in progress (0/1 completed, 2 skipped)'], Applied: ['False', 'InProgress']
    });

    expect(chartWaitWithoutReport(l68, '0.3.1-e3p.35')).toBe(true);
    expect(chartWaitWithoutReport(l68, '0.3.1-e3p.36')).toBe(false);
    expect(chartWaitWithoutReport(l68, '')).toBe(false);
    expect(chartWaitWithoutReport(release({
      ...done, OSUpgraded: ['False', 'InProgress'], Applied: ['False', 'InProgress']
    }), '0.3.1-e3p.35')).toBe(false);
    expect(chartWaitWithoutReport(release({ HelmChartsUpgraded: ['False', 'InProgress'] }, { status: { version: TO } }), '0.3.1-e3p.35')).toBe(false);
    expect(chartWaitWithoutReport(l69, '0.3.1-e3p.35')).toBe(false);
  });
});

describe('the texts', () => {
  const c = l10n.components;

  it('say plainly that the upgrade goes on with the corrected values, and that no node is upgraded again', () => {
    const title = format(c.correction.title, {
      version: TO, phase: l10n.release.phase.HelmChartsUpgraded, chart: 'cert-manager', hasChart: 'yes'
    });

    expect(title).toBe(`The upgrade to release ${ TO } stopped in the phase Applications, at chart cert-manager. When the values are the cause (the error says so, for example a value the chart's schema refuses), correct them in the row of cert-manager below and apply. The upgrade then goes on with the corrected values: the Lifecycle Manager checks the phases that are done again (no node is upgraded or restarted again) and upgrades the charts with the new values.`);
    expect(format(c.correction.title, {
      version: TO, phase: 'Applications', chart: '', hasChart: 'no'
    })).not.toMatch(/at chart|row of/);
    expect(format(c.correction.reviewWhat, { chart: 'cert-manager', version: TO })).toMatch(/goes on with the failed upgrade.*No node is upgraded or restarted again\.$/);
    expect(format(c.correction.reviewRemove, { chart: 'cert-manager', version: TO })).toMatch(/values of the release alone/);
    expect(c.correction.apply).toBe('Apply and continue the upgrade');
  });

  it('no longer say that values cannot be changed after a failed upgrade', () => {
    expect(c.blocked.upgradeRunning).not.toMatch(/after its upgrade has failed/);
    expect(c.blocked.upgradeRunning).toMatch(/refuses any change of the Release until the upgrade has ended/);
    expect(c.blocked.upgradeFailed).toMatch(/outside the charts.*Retry/);
  });

  it('say which Lifecycle Manager refuses, instead of failing silently', () => {
    expect(format(c.correction.refused, { error: 'cannot edit while upgrade is in "InProgress" state' })).toBe('The Lifecycle Manager refuses the correction: cannot edit while upgrade is in "InProgress" state');
    expect(format(c.correction.oldLcm, { lcm: '0.3.1-e3p.35', needed: CHART_REPORT_LCM })).toBe('This cluster runs Lifecycle Manager 0.3.1-e3p.35. A correction after an upgrade failed on a chart needs Lifecycle Manager 0.3.1-e3p.36 or later.');
    expect(format(c.correction.oldLcmWait, { lcm: '0.3.1-e3p.35', needed: CHART_REPORT_LCM })).toMatch(/^This cluster runs Lifecycle Manager 0\.3\.1-e3p\.35, which does not report .* from this page or with kubectl\. Lifecycle Manager 0\.3\.1-e3p\.36 or later reports/);
  });

  it('point from the failure to the tab, and say that Retry is not the remedy for a chart', () => {
    expect(l10n.failure.noteChart).toMatch(/Retry does not help.*Chart values tab/);
    expect(format(c.correction.chartError, { chart: 'cert-manager' })).toBe('Why chart cert-manager failed (the Lifecycle Manager, with the last error of Helm):');
  });
});

describe('the page', () => {
  it('shows the chart\'s error in the row of that chart', () => {
    expect(page).toContain('v-if="chartFix && chartFix.chart === c.chart"');
    expect(page).toContain('data-testid="elemental3-component-chart-error"');
  });

  it('offers the correction with its own banner, button text and review text, and says why a refusal happened', () => {
    expect(page).toContain('v-if="!configureBlock && chartFix && chartFix.upgrade"');
    expect(page).toContain('elemental3.components.correction.apply');
    expect(page).toContain('elemental3.components.correction.reviewWhat');
    expect(page).toContain('correctionRefused(valuesDryRun)');
    expect(page).toContain('this.chartFix.upgrade && isWebhookRefusal(errorText(e)) ? this.correctionRefused(errorText(e))');
    expect(page).toContain('data-testid="elemental3-components-old-lcm"');
  });

  it('puts the chart note in the failure box instead of the note on node retries', () => {
    const box = page.slice(page.indexOf('data-testid="elemental3-upgrade-failure"'), page.indexOf('data-testid="elemental3-upgrade-retry"'));

    expect(box.indexOf('elemental3.failure.noteChart')).toBeGreaterThan(-1);
    expect(box.indexOf('elemental3.failure.noteChart')).toBeLessThan(box.indexOf('elemental3.failure.note\''));
  });

  it('is 0.7.26', () => {
    expect(JSON.parse(read('package.json')).version).toBe('0.7.26');
  });
});
