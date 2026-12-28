/**
 * The values of the Helm charts of a release on a running cluster (J-MANAGE-08, the chart value part).
 *
 * The charts of a release are upgraded by the Lifecycle Manager; a user's own values for them are part of
 * the cluster's one Release object (`spec.componentConfiguration.helm`). A Lifecycle Manager that knows
 * the reason `VersionApplied` accepts a change of that field without a new version and then upgrades only
 * the charts whose values changed: no node is visited. The page writes that one field and reads the
 * Release's conditions; it does nothing to a chart itself.
 */
import jsyaml from 'js-yaml';

/** HelmChart objects of the Helm controller in the workload cluster; the Lifecycle Manager works through them */
export const HELM_CHARTS_PATH = '/apis/helm.cattle.io/v1/namespaces/kube-system/helmcharts';
/** Label the Lifecycle Manager puts on the HelmChart objects of the charts it upgrades */
export const RELEASE_NAME_LABEL = 'lifecycle.suse.com/release';
/** A HelmChart object with this annotation is ignored by the Helm controller (Rancher's upgrade controller) */
export const UNMANAGED_ANNOTATION = 'helmcharts.helm.cattle.io/unmanaged';
/** Reason of the OS and Kubernetes conditions while only the configuration of the components is reconciled */
export const VERSION_APPLIED = 'VersionApplied';
export const LIFECYCLE_MANAGER_CHARTS = ['elemental-lifecycle-manager', 'elemental-lifecycle-manager-crds'];
/** Longest values text the form takes, in characters: the Release is one object in etcd */
export const MAX_VALUES_LENGTH = 100000;

export type Values = { [key: string]: any };

export interface ComponentRow {
  /** Name of the chart as the release manifest and `componentConfiguration` name it */
  chart: string;
  /** Name of the HelmChart object */
  name: string;
  version: string;
  namespace: string;
  /** The Lifecycle Manager's own charts: a change restarts the Lifecycle Manager */
  lifecycleManager: boolean;
  /** Values the HelmChart object states: those of the release manifest with the user's on top */
  effective: Values | null;
  /** The user's own values in the Release; null when there are none */
  custom: Values | null;
  /** Name of the Secret the Release takes values from, '' when none */
  secret: string;
}

/** The chart a HelmChart object installs: the last part of an OCI reference, else the chart name. */
export function chartKey(helmChart: any): string {
  const chart = `${ helmChart?.spec?.chart || '' }`;
  const last = chart.includes('/') ? chart.slice(chart.lastIndexOf('/') + 1) : chart;

  return last || `${ helmChart?.metadata?.name || '' }`;
}

function isMap(v: any): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function releaseEntries(release: any): any[] {
  const helm = release?.spec?.componentConfiguration?.helm;

  return Array.isArray(helm) ? helm.filter((e: any) => !!e?.chart) : [];
}

/**
 * The charts of the release that are installed and that the Lifecycle Manager upgrades: HelmChart objects
 * with its label that the Helm controller manages. A chart that only Rancher manages (its upgrade
 * controller) is not listed: the Lifecycle Manager leaves it alone, and would ignore values for it.
 */
export function componentRows(helmCharts: any[] | null | undefined, release: any): ComponentRow[] {
  const entries = releaseEntries(release);

  return (helmCharts || []).filter((h) => {
    const meta = h?.metadata || {};

    return !!meta.labels?.[RELEASE_NAME_LABEL] && !(UNMANAGED_ANNOTATION in (meta.annotations || {}));
  }).map((h) => {
    const chart = chartKey(h);
    const entry = entries.find((e) => e.chart === chart);

    return {
      chart,
      name:             `${ h.metadata?.name || '' }`,
      version:          `${ h.spec?.version || '' }`,
      namespace:        `${ h.spec?.targetNamespace || '' }`,
      lifecycleManager: LIFECYCLE_MANAGER_CHARTS.includes(chart),
      effective:        isMap(h.spec?.values) && Object.keys(h.spec.values).length ? h.spec.values : null,
      custom:           isMap(entry?.values) && Object.keys(entry.values).length ? entry.values : null,
      secret:           `${ entry?.valuesFrom?.secretRef?.name || '' }`,
    };
  }).sort((a, b) => a.chart.localeCompare(b.chart));
}

export interface ParsedValues {
  /** The values; null when the text is empty (no own values) or not usable */
  values: Values | null;
  /** '' when usable; `yaml` not YAML, `notMap` YAML that is not a mapping, `tooLarge` */
  error: '' | 'yaml' | 'notMap' | 'tooLarge';
  /** The parser's message for `yaml` */
  detail: string;
}

/**
 * Values as typed: YAML whose top level is a mapping, as in a chart's values file. Empty text, or only
 * comments, means "no own values". Only plain YAML is taken (no tags that build other things than data).
 * Rancher provides js-yaml 4 at run time and the unit tests run with js-yaml 3: only what both have is used.
 */
export function parseValues(text: string): ParsedValues {
  const t = `${ text || '' }`;

  if (t.length > MAX_VALUES_LENGTH) {
    return {
      values: null, error: 'tooLarge', detail: ''
    };
  }
  let parsed: any;

  try {
    // The core schema: plain data only, in js-yaml 3 (where `load` alone would also build functions) and in js-yaml 4
    parsed = jsyaml.load(t, { schema: jsyaml.CORE_SCHEMA });
  } catch (e: any) {
    return {
      values: null, error: 'yaml', detail: `${ e?.reason || e?.message || e }`.split('\n')[0] + (e?.mark ? ` (line ${ e.mark.line + 1 })` : '')
    };
  }
  if (parsed === undefined || parsed === null) {
    return {
      values: null, error: '', detail: ''
    };
  }
  if (!isMap(parsed)) {
    return {
      values: null, error: 'notMap', detail: ''
    };
  }
  // What is written is JSON: dates and other non-JSON scalars become what JSON makes of them
  const values = JSON.parse(JSON.stringify(parsed));

  return {
    values: Object.keys(values).length ? values : null, error: '', detail: ''
  };
}

function sorted(v: any): any {
  if (Array.isArray(v)) {
    return v.map(sorted);
  }
  if (isMap(v)) {
    return Object.keys(v).sort().reduce((acc: Values, k) => ({ ...acc, [k]: sorted(v[k]) }), {});
  }

  return v;
}

/** Values as YAML with sorted keys, so that the same values always read the same; '' for none. */
export function valuesText(values: Values | null | undefined): string {
  if (!isMap(values) || !Object.keys(values as Values).length) {
    return '';
  }

  return jsyaml.dump(sorted(values), {
    schema: jsyaml.CORE_SCHEMA, lineWidth: -1, noRefs: true
  });
}

export function sameValues(a: Values | null | undefined, b: Values | null | undefined): boolean {
  return JSON.stringify(sorted(a || {})) === JSON.stringify(sorted(b || {}));
}

export interface DiffLine {
  /** ' ' unchanged, '-' only before, '+' only after */
  op: ' ' | '-' | '+';
  text: string;
}

/** Line difference of two texts (longest common subsequence). Texts too large for it are shown whole. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before ? before.replace(/\n$/, '').split('\n') : [];
  const b = after ? after.replace(/\n$/, '').split('\n') : [];

  if (a.length * b.length > 4000000) {
    return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))];
  }
  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..]
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));

  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ op: '-', text: a[i++] });
    } else {
      out.push({ op: '+', text: b[j++] });
    }
  }
  while (i < a.length) {
    out.push({ op: '-', text: a[i++] });
  }
  while (j < b.length) {
    out.push({ op: '+', text: b[j++] });
  }

  return out;
}

/**
 * The merge patch that gives one chart other values and leaves everything else in the Release as it is:
 * the version, the registry, and the entries of the other charts. `values` null removes the user's values
 * of the chart. An entry's other settings (values from a Secret, the upgrade priority) are kept.
 * A list in a merge patch replaces the whole list, so all entries are sent.
 */
export function componentConfigPatch(release: any, chart: string, values: Values | null): any {
  const clean = (e: any, newValues?: Values | null) => {
    const out: any = { chart: e.chart };
    const v = newValues === undefined ? e.values : newValues;

    if (typeof e.priorityUpgrade === 'boolean') {
      out.priorityUpgrade = e.priorityUpgrade;
    }
    if (isMap(v) && Object.keys(v).length) {
      out.values = v;
    }
    // The schema refuses `valuesFrom` without a Secret reference
    if (e.valuesFrom?.secretRef?.name) {
      out.valuesFrom = { secretRef: { name: e.valuesFrom.secretRef.name, keys: e.valuesFrom.secretRef.keys || [] } };
    }

    return out;
  };
  const entries = releaseEntries(release);
  const helm = entries.some((e) => e.chart === chart) ? entries.map((e) => (e.chart === chart ? clean(e, values) : clean(e))) : [...entries.map((e) => clean(e)), clean({ chart }, values)];
  const kept = helm.filter((e) => Object.keys(e).length > 1);

  return { spec: { componentConfiguration: kept.length ? { helm: kept } : null } };
}

function cond(release: any, type: string): any {
  return (release?.status?.conditions || []).find((c: any) => c.type === type);
}

function observed(release: any): boolean {
  const gen = release?.metadata?.generation;
  const seen = release?.status?.observedGeneration;

  return !gen || !seen || seen >= gen;
}

/**
 * True when the Lifecycle Manager reconciles the Release for a change of its component configuration
 * alone: it has marked the OS and Kubernetes phases as having nothing to do.
 */
export function componentsOnly(release: any): boolean {
  return !!release && observed(release) && cond(release, 'OSUpgraded')?.reason === VERSION_APPLIED;
}

export type ConfigureBlock = '' | 'noRelease' | 'neverApplied' | 'upgradeRunning' | 'upgradeFailed';

/** The phases that upgrade the charts of the release: on the page "Applications needed first" and "Applications" */
export const APPLICATION_PHASES = ['PriorityHelmChartsUpgraded', 'HelmChartsUpgraded'];
/** The other conditions an upgrade can fail in: a change of chart values does not correct any of them */
const NOT_A_CHART = ['PreflightPassed', 'ManifestResolved', 'LCMUpgraded', 'OSUpgraded', 'KubernetesUpgraded'];

/**
 * The chart a failure message of the Lifecycle Manager's chart phase names, '' when it names none. Its helm
 * reconciler writes "Chart <name> upgrade failed[: detail]" (the usual case: the job of the chart failed twice),
 * "Failed to upgrade chart \"<name>\"[: detail]" (strict mode) and "Failed to reconcile chart <name>: <error>".
 */
export function failedChartName(message: string): string {
  const t = `${ message || '' }`;
  const m = /^Chart (\S+) upgrade failed(?::|$)/.exec(t) || /^Failed to upgrade chart "([^"]+)"/.exec(t) || /^Failed to reconcile chart (\S+?):/.exec(t);

  return m ? m[1] : '';
}

export interface ChartFailure {
  /** The condition that failed: PriorityHelmChartsUpgraded or HelmChartsUpgraded */
  phase: string;
  /** The chart the message names, '' when it names none */
  chart: string;
  /** The Lifecycle Manager's message, with the last error Helm printed */
  message: string;
  /** In an upgrade to a new version (spec.version is not the applied one); false for a change of values alone */
  upgrade: boolean;
}

/**
 * An upgrade (or a change of values) that failed because of a chart, so that correcting the chart's values in the
 * Release is the way on (C67; the Lifecycle Manager's docs/monitor-and-troubleshoot.md). That is when all of this holds:
 *  - the Lifecycle Manager has seen the current spec (observedGeneration);
 *  - its Applied condition has the reason Failed. Its admission webhook takes a change of the Release only when
 *    Applied is absent, True or Failed (validateNoUpgradeInProgress); while the upgrade is in progress it refuses;
 *  - a chart phase (PriorityHelmChartsUpgraded or HelmChartsUpgraded) has the reason Failed;
 *  - no other phase failed (pre-flight checks, manifest, Lifecycle Manager, OS, Kubernetes). After a failure there
 *    the webhook would take a change as well, but new values correct nothing: a node needs the retry, or the
 *    cause is not a chart's values.
 * In an upgrade to a new version a Lifecycle Manager before 0.3.1-e3p.36 never gets here: it keeps the chart phase in
 * progress while the chart's job is retried (see chartWaitWithoutReport).
 */
export function chartFailure(release: any): ChartFailure | null {
  if (!release || !observed(release) || cond(release, 'Applied')?.reason !== 'Failed') {
    return null;
  }
  if (NOT_A_CHART.some((t) => cond(release, t)?.reason === 'Failed')) {
    return null;
  }
  const failed = APPLICATION_PHASES.map((t) => cond(release, t)).find((c) => c?.reason === 'Failed');

  if (!failed) {
    return null;
  }
  const message = `${ failed.message || '' }`;

  return {
    phase: `${ failed.type }`, chart: failedChartName(message), message, upgrade: !!release.spec?.version && release.status?.version !== release.spec.version
  };
}

/** The carried Lifecycle Manager from which the Release has the time limit of the Kubernetes phase (C71, C72) */
export const NODE_TIMEOUT_LCM = '0.3.1-e3p.39';

/**
 * C72: whether a Lifecycle Manager of this chart version knows the Release field kubernetesNodeTimeout: 'yes' from
 * 0.3.1-e3p.39 of the carried build on, 'no' before it and for upstream 0.3.1 and older, 'unknown' otherwise.
 */
export function lcmHasNodeTimeout(version: string): 'yes' | 'no' | 'unknown' {
  const v = `${ version || '' }`.trim().replace(/^v/, '');
  const carried = /^0\.3\.1-e3p\.(\d+)$/.exec(v);

  if (carried) {
    return Number(carried[1]) >= 39 ? 'yes' : 'no';
  }

  return /^0\.(?:[0-2]\.\d+|3\.[01])(?:-.*)?$/.test(v) ? 'no' : 'unknown';
}

/** The carried Lifecycle Manager from which a chart that refuses its values in an upgrade is reported failed (L68 F3) */
export const CHART_REPORT_LCM = '0.3.1-e3p.36';

/**
 * Whether a Lifecycle Manager of this chart version reports a chart that refuses its values in an upgrade to a new
 * version as failed (after two failed attempts of the chart's job), so that the Release can be corrected: 'yes' from
 * 0.3.1-e3p.36 of the carried build on, 'no' before it and for upstream 0.3.1 and older, 'unknown' for anything else
 * (another line of versions, or no version read).
 */
export function lcmReportsChartFailure(version: string): 'yes' | 'no' | 'unknown' {
  const v = `${ version || '' }`.trim().replace(/^v/, '');
  const carried = /^0\.3\.1-e3p\.(\d+)$/.exec(v);

  if (carried) {
    return Number(carried[1]) >= 36 ? 'yes' : 'no';
  }

  return /^0\.(?:[0-2]\.\d+|3\.[01])(?:-.*)?$/.test(v) ? 'no' : 'unknown';
}

/**
 * True when an upgrade to a new version is in a chart phase that is in progress, on a Lifecycle Manager that does
 * not report a chart that refuses its values (before 0.3.1-e3p.36). If a chart refuses its values there, the phase
 * stays in progress while the job is retried, and the webhook refuses every change of the Release meanwhile: the
 * page says so instead of only "being applied".
 */
export function chartWaitWithoutReport(release: any, lcmVersion: string): boolean {
  if (!release || !observed(release) || !release.status?.version || release.status.version === release.spec?.version) {
    return false;
  }
  if (cond(release, 'Applied')?.reason === 'Failed' || lcmReportsChartFailure(lcmVersion) !== 'no') {
    return false;
  }

  return APPLICATION_PHASES.some((t) => cond(release, t)?.reason === 'InProgress');
}

function failedState(release: any): boolean {
  return cond(release, 'Applied')?.reason === 'Failed' || (release?.status?.conditions || []).some((c: any) => c?.status !== 'True' && c?.reason === 'Failed');
}

/**
 * Whether values can be changed now. They can when the cluster has a Release whose version is applied and
 * nothing is being applied: after an upgrade, after a change of values, and after a change of values that
 * failed (to correct it). They can also when an upgrade to a new version failed because of a chart
 * (chartFailure): then the correction is how the upgrade goes on. Not without a Release: creating one would
 * start an upgrade to the release the cluster already runs, and that visits every node. Not while anything is
 * being applied (the Lifecycle Manager refuses), and not after an upgrade failed elsewhere ('upgradeFailed': the
 * retry, or what the failure says, is the remedy there; new values change nothing about it).
 */
export function configureBlock(release: any): ConfigureBlock {
  if (!release) {
    return 'noRelease';
  }
  if (!release.status?.version || release.status.version !== release.spec?.version) {
    // An upgrade to another version is under way or has failed, or no version was ever applied
    if (chartFailure(release)) {
      return '';
    }
    if (!release.status?.version) {
      return 'neverApplied';
    }

    return observed(release) && failedState(release) ? 'upgradeFailed' : 'upgradeRunning';
  }
  if (!observed(release)) {
    return 'upgradeRunning';
  }
  const applied = cond(release, 'Applied');

  return !applied || applied.status === 'True' || applied.reason === 'Failed' ? '' : 'upgradeRunning';
}

export type ComponentChangeState = 'none' | 'pending' | 'inProgress' | 'failed' | 'applied';

export interface ComponentChange {
  state: ComponentChangeState;
  /** What the Lifecycle Manager says: the failure with Helm's error, or the progress */
  message: string;
}

const CHART_PHASES = ['LCMUpgraded', 'PriorityHelmChartsUpgraded', 'HelmChartsUpgraded'];

/**
 * How far the last change of the component configuration is. `none` when the Release's conditions are
 * those of an upgrade (or there is no Release).
 */
export function componentChange(release: any): ComponentChange {
  if (!release || !observed(release) || !componentsOnly(release)) {
    return { state: 'none', message: '' };
  }
  const applied = cond(release, 'Applied');
  const phases = CHART_PHASES.map((t) => cond(release, t)).filter((c) => !!c);
  const failed = phases.find((c) => c.reason === 'Failed');

  if (failed || applied?.reason === 'Failed') {
    return { state: 'failed', message: `${ failed?.message || applied?.message || '' }` };
  }
  if (applied?.status === 'True') {
    return { state: 'applied', message: `${ cond(release, 'HelmChartsUpgraded')?.message || '' }` };
  }
  const active = phases.find((c) => c.reason === 'InProgress');

  return active ? { state: 'inProgress', message: `${ active.message || '' }` } : { state: 'pending', message: '' };
}

/**
 * Where a typed change of chart values stands on the cluster page (C54, J-MANAGE-08: "UI steps <= 3"). The values
 * are typed into the chart's row on the Chart values tab; the difference is shown under it as it is typed, and the
 * API server and the Lifecycle Manager's webhook judge the change in a dry run a moment after the typing stops.
 * Apply is offered only in state 'ready': the dry run accepted exactly the text that is in the field now. So the
 * review of 0.7.0 to 0.7.18 is kept, on the same page, without its own button: tab, type, Apply.
 */
export type ValuesApplyState = 'unchanged' | 'invalid' | 'checking' | 'refused' | 'ready';

export interface ValuesApplyInput {
  /** The typed values differ from the chart's custom values */
  changed: boolean;
  /** The typed text is not a values mapping (parseValues gave an error) */
  invalid: boolean;
  /** The text in the field now */
  text: string;
  /** The text the last dry run judged; null when none has been made since the last change */
  checkedText: string | null;
  /** A dry run is under way */
  checking: boolean;
  /** What the dry run refused with; '' when it accepted */
  refusal: string;
}

export function valuesApplyState(i: ValuesApplyInput): ValuesApplyState {
  if (i.invalid) {
    return 'invalid';
  }
  if (!i.changed) {
    return 'unchanged';
  }
  if (i.checking || i.checkedText === null || i.checkedText !== i.text) {
    return 'checking';
  }

  return i.refusal ? 'refused' : 'ready';
}

/** How long after the last keystroke the dry run is made, in milliseconds. */
export const VALUES_CHECK_DELAY_MS = 700;
