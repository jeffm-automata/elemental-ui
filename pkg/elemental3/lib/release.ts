/**
 * The Elemental release of a cluster and its upgrade, as the detail page shows it.
 *
 * One `Release` object (lifecycle.suse.com/v1alpha1) in the workload cluster names a release manifest
 * version and the registry it comes from. The Lifecycle Manager in the cluster upgrades the OS, RKE2 and
 * the release's Helm charts to that one version and reports each phase as a condition. The UI writes that
 * one object and shows its conditions. No imports: plain data in, plain data out.
 */

export const RELEASE_API = {
  group: 'lifecycle.suse.com', version: 'v1alpha1', resource: 'releases', kind: 'Release'
};
/** Where the Lifecycle Manager is installed by the release's chart */
export const RELEASE_NAMESPACE = 'elemental-system';

export type UpgradePhaseState = 'done' | 'active' | 'waiting' | 'error' | 'skipped';

export interface UpgradePhase {
  type: string;
  state: UpgradePhaseState;
  reason: string;
  message: string;
  since: string;
}

/** The Lifecycle Manager's phases in the order it runs them. `Applied` is the summary and is not a phase. */
export const UPGRADE_PHASES = ['ManifestResolved', 'LCMUpgraded', 'PriorityHelmChartsUpgraded', 'OSUpgraded', 'KubernetesUpgraded', 'HelmChartsUpgraded'];

export interface ReleaseRef {
  /** OCI repository of the release manifest, without tag */
  registry: string;
  /** Manifest version (the tag) */
  version: string;
}

/** registry/path/rke2-manifest:1.37.2-20.3 -> { registry: registry/path/rke2-manifest, version: 1.37.2-20.3 } */
export function parseManifestRef(ref: string): ReleaseRef | null {
  const clean = (ref || '').trim().replace(/^oci:\/\//, '');
  const slash = clean.lastIndexOf('/');
  const colon = clean.lastIndexOf(':');

  if (!clean || colon <= slash || colon === clean.length - 1) {
    return null;
  }

  return { registry: clean.slice(0, colon), version: clean.slice(colon + 1) };
}

export function manifestRef(r: ReleaseRef): string {
  return `${ r.registry }:${ r.version }`;
}

/**
 * A version as the Lifecycle Manager's admission webhook reads it: `version.Parse` of
 * k8s.io/apimachinery/pkg/util/version (internal/webhook/v1alpha1/release_webhook.go, validateReleaseVersion).
 * `semver` is false when the text is only a "generic" version (two or more numeric fields followed by
 * anything); then nothing after the numeric fields takes part in a comparison.
 */
export interface ParsedVersion { components: string[]; semver: boolean; preRelease: string }

// The two expressions of the Go package, with Go's \s written out (JavaScript's \s matches more).
const VERSION_RE = /^[\t\n\f\r ]*v?([0-9]+(?:\.[0-9]+)*)([^\n]*)$/;
const EXTRA_RE = /^(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?[\t\n\f\r ]*$/;
const MAX_UINT = '18446744073709551615';

/** strconv.ParseUint(s, 10, 0): the digits without leading zeros, or null when s is not an unsigned 64-bit number. */
function uint(s: string): string | null {
  if (!/^[0-9]+$/.test(s)) {
    return null;
  }
  const n = s.replace(/^0+(?=[0-9])/, '');

  return n.length > MAX_UINT.length || (n.length === MAX_UINT.length && n > MAX_UINT) ? null : n;
}

/** Order of two numbers given as digits without leading zeros. */
function cmpUint(a: string, b: string): number {
  if (a.length !== b.length) {
    return a.length < b.length ? -1 : 1;
  }

  return a === b ? 0 : (a < b ? -1 : 1);
}

const zeroPrefixed = (s: string) => s.startsWith('0') && s !== '0';

function parseAs(text: string, semver: boolean): ParsedVersion | null {
  const parts = VERSION_RE.exec(`${ text ?? '' }`);

  if (!parts) {
    return null;
  }
  const fields = parts[1].split('.');

  if ((semver && fields.length !== 3) || (!semver && fields.length < 2)) {
    return null;
  }
  const components: string[] = [];

  for (let i = 0; i < fields.length; i++) {
    const n = uint(fields[i]);

    if (((i === 0 || semver) && zeroPrefixed(fields[i])) || n === null) {
      return null;
    }
    components.push(n);
  }
  let preRelease = '';

  if (semver && parts[2] !== '') {
    const extra = EXTRA_RE.exec(parts[2]);

    if (!extra) {
      return null;
    }
    preRelease = extra[1] || '';
    if (preRelease.split('.').some((f) => uint(f) !== null && zeroPrefixed(f))) {
      return null;
    }
  }

  return {
    components, semver, preRelease
  };
}

/**
 * The version the webhook would accept for `Release.spec.version`: a semantic version (a leading "v" is
 * tolerated), else a generic one. null when the webhook would refuse the text ("is not a semantic version").
 */
export function parseVersion(v: string): ParsedVersion | null {
  if (!v) {
    return null;
  }

  return parseAs(v, true) || parseAs(v, false);
}

function compareParsed(v: ParsedVersion, o: ParsedVersion): number {
  const common = Math.min(v.components.length, o.components.length);

  for (let i = 0; i < common; i++) {
    const c = cmpUint(v.components[i], o.components[i]);

    if (c !== 0) {
      return c;
    }
  }
  const nonZero = (rest: string[]) => rest.some((n) => n !== '0');

  if (o.components.length < v.components.length && nonZero(v.components.slice(common))) {
    return 1;
  }
  if (o.components.length > v.components.length && nonZero(o.components.slice(common))) {
    return -1;
  }
  if (!v.semver || !o.semver) {
    return 0;
  }
  if (v.preRelease === '' && o.preRelease !== '') {
    return 1;
  }
  if (v.preRelease !== '' && o.preRelease === '') {
    return -1;
  }
  if (v.preRelease === o.preRelease) {
    return 0;
  }
  const vp = v.preRelease.split('.');
  const op = o.preRelease.split('.');

  for (let i = 0; i < vp.length && i < op.length; i++) {
    const vn = uint(vp[i]);
    const on = vn === null ? null : uint(op[i]);

    if (vn !== null && on !== null) {
      const c = cmpUint(vn, on);

      if (c !== 0) {
        return c;
      }
      continue;
    }
    // Not two numbers: the fields are compared as text, also a number against a text. This is where the
    // webhook leaves semantic versioning (there a number is always lower than a text).
    if (op[i] < vp[i]) {
      return 1;
    }
    if (op[i] > vp[i]) {
      return -1;
    }
  }
  if (op.length !== vp.length) {
    return op.length < vp.length ? 1 : -1;
  }

  return 0;
}

/**
 * The order of two release versions exactly as the Lifecycle Manager's admission webhook decides it for
 * "may a cluster on `b` be set to `a`": positive when a is higher (accepted), 0 when equal and negative
 * when lower (both refused), NaN when the webhook would answer with an error. It is the webhook's
 * `validateReleaseVersion(a).Compare(b)`, so `a` is the new version and `b` the applied one, and the
 * arguments are not interchangeable in the corner cases: `b` is read the way `a` could be read
 * (semantic or generic).
 *
 * This is NOT semantic version precedence. Three things differ, and all are kept on purpose, because
 * the picker must offer what the webhook accepts and nothing else:
 *  - "1.37.2-20.3" is a pre-release of 1.37.2 for both, but a numeric field against a non-numeric one
 *    is compared as text here ("4" > "3-e3p", "10" < "3-e3p"), while semantic versioning calls every
 *    number lower. So 1.37.2-26.4 is higher than 1.37.2-26.3-e3p.1 and 1.37.2-26.10 is lower.
 *  - Because of that the order is not transitive: 26.10 < 26.3-e3p.1 < 26.4 < 26.10. Sorting a list
 *    with it gives a usable order only while no such triple is in the list.
 *  - A text that is no semantic version but starts with two or more numeric fields ("1.37",
 *    "1.37.2.1", "1.37.2-26.3_x") is accepted and compared by its numeric fields alone.
 * Unit tests replay a table printed by the webhook's own function (lib/__tests__/webhook-order.json).
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);

  if (!x) {
    return NaN;
  }
  const y = parseAs(b, x.semver);

  return y ? compareParsed(x, y) : NaN;
}

function cond(release: any, type: string): any {
  return (release?.status?.conditions || []).find((c: any) => c.type === type);
}

function phaseState(c: any): UpgradePhaseState {
  if (!c) {
    return 'waiting';
  }
  // VersionApplied: the phase had nothing to do because only the configuration of the components changed
  if (c.reason === 'Skipped' || c.reason === 'VersionApplied') {
    return 'skipped';
  }
  if (c.status === 'True') {
    return 'done';
  }
  if (c.reason === 'Failed') {
    return 'error';
  }
  if (c.reason === 'InProgress') {
    return 'active';
  }

  return 'waiting';
}

/** True when the conditions describe the current spec and not the one before the last edit. */
export function isObserved(release: any): boolean {
  const gen = release?.metadata?.generation;
  const seen = release?.status?.observedGeneration;

  return !gen || !seen || seen >= gen;
}

export function upgradePhases(release: any): UpgradePhase[] {
  const fresh = isObserved(release);

  return UPGRADE_PHASES.map((type) => {
    const c = cond(release, type);

    return {
      type,
      state:   fresh ? phaseState(c) : 'waiting',
      reason:  fresh ? (c?.reason || '') : '',
      message: fresh ? (c?.message || '') : '',
      since:   fresh ? (c?.lastTransitionTime || '') : '',
    };
  });
}

export type UpgradeState = 'none' | 'pending' | 'inProgress' | 'failed' | 'applied';

/** Overall state of the cluster's Release. */
export function upgradeState(release: any): UpgradeState {
  if (!release) {
    return 'none';
  }
  if (!isObserved(release)) {
    return 'pending';
  }
  const applied = cond(release, 'Applied');

  if (applied?.status === 'True' && release.status?.version === release.spec?.version) {
    return 'applied';
  }
  const phases = upgradePhases(release);

  if (applied?.reason === 'Failed' || phases.some((p) => p.state === 'error')) {
    return 'failed';
  }
  if (!applied && !phases.some((p) => p.state !== 'waiting')) {
    return 'pending';
  }

  return 'inProgress';
}

/** Version the cluster runs now according to the Lifecycle Manager; '' when no Release was ever applied. */
export function appliedVersion(release: any): string {
  return release?.status?.version || '';
}

export interface ReleaseOption {
  registry: string;
  version: string;
  /** Where the UI learned about this release */
  source: 'catalog' | 'nodeImage' | 'image' | 'cluster';
  /** Only from the release catalog: the name the release manifest states. A cluster stays within one lineage. */
  lineage?: string;
  /** Only from the release catalog: Kubernetes and operating system versions the manifest states */
  kubernetes?: string;
  os?: string;
  /** Only from the release catalog: the entry is the last known one, its source did not answer */
  stale?: boolean;
  /** Only from the release catalog: name of the ReleaseSource the entry comes from */
  catalogSource?: string;
  /** Only from the release catalog: an administrator withdrew the release (annotation lifecycle.suse.com/withdrawn); never offered */
  withdrawn?: boolean;
  /** The reason the administrator gave; '' when none */
  withdrawnReason?: string;
}

export interface OfferedRelease extends ReleaseOption {
  /** Why this release is not a valid target; '' when it is offered */
  blocked: '' | 'notNewer' | 'notComparable' | 'otherLineage' | 'withdrawn' | 'skippedMinor';
}

/** Major and minor of a Kubernetes version ('v1.37.2+rke2r1' -> [1, 37]); null when it has none. */
export function kubernetesMinor(version: string | undefined | null): [number, number] | null {
  const m = /^v?(\d+)\.(\d+)/.exec(`${ version || '' }`.trim());

  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Whether a release with Kubernetes `target` skips a minor version for a cluster on `current`: the same major and a
 * minor more than one above. Unknown versions skip nothing (the Lifecycle Manager's webhook decides then).
 * The webhook's rule (SkippedMinor in internal/upgradepath of the Lifecycle Manager) compares with the lowest
 * version a node runs; the page passes that when it knows the nodes, else the Kubernetes of the current release.
 */
export function skipsMinor(target: string | undefined, current: string | undefined): boolean {
  const t = kubernetesMinor(target);
  const c = kubernetesMinor(current);

  return !!t && !!c && t[0] === c[0] && t[1] > c[1] + 1;
}

/**
 * Releases a cluster can be upgraded to, out of the releases the management side knows about.
 * A release is offered when it is newer than the current one and of the same lineage. The lineage is
 * the name the release manifest states when the release catalog says it for both the current release
 * (`currentLineage`) and the candidate; otherwise it is the name of the manifest repository. The rest
 * is returned with the reason, so the page can say why it is not offered instead of silently hiding it.
 * A release the catalog marks as withdrawn is not offered even when it is newer and of the same lineage.
 * Same rule as `Reachable` in the catalog controller (internal/catalog/reach.go of the Lifecycle Manager), plus
 * (C54) a release whose Kubernetes skips a minor version of `currentKubernetes` is not offered either.
 */
export function offeredReleases(known: ReleaseOption[], current: ReleaseRef | null, currentLineage = '', currentKubernetes = ''): OfferedRelease[] {
  const seen: string[] = [];
  const out: OfferedRelease[] = [];

  (known || []).forEach((k) => {
    const key = manifestRef(k);

    if (!k.registry || !k.version || seen.includes(key)) {
      return;
    }
    seen.push(key);
    let blocked: OfferedRelease['blocked'] = '';

    if (current?.version) {
      const cmp = compareVersions(k.version, current.version);

      if (Number.isNaN(cmp)) {
        blocked = 'notComparable';
      } else if (cmp <= 0) {
        blocked = 'notNewer';
      }
    }
    if (!blocked && currentLineage && k.lineage) {
      if (currentLineage !== k.lineage) {
        blocked = 'otherLineage';
      }
    } else if (!blocked && current?.registry && repositoryName(current.registry) !== repositoryName(k.registry)) {
      blocked = 'otherLineage';
    }
    // Withdrawn in the catalog: known (the page can still name it and say why), never offered
    if (!blocked && k.withdrawn) {
      blocked = 'withdrawn';
    }
    // More than one Kubernetes minor version ahead (C54, J-UPGRADE-09): Kubernetes does not support the skip and the
    // Lifecycle Manager refuses it; the catalog knows the target's Kubernetes version
    if (!blocked && currentKubernetes && skipsMinor(k.kubernetes, currentKubernetes)) {
      blocked = 'skippedMinor';
    }
    out.push({ ...k, blocked });
  });

  return out.sort((a, b) => {
    const cmp = compareVersions(b.version, a.version);

    return Number.isNaN(cmp) ? a.version.localeCompare(b.version) : cmp;
  });
}

/** Last path element of a manifest repository: the lineage (rke2-manifest, or a solution's manifest). */
export function repositoryName(registry: string): string {
  return (registry || '').split('/').pop() || '';
}

/**
 * How the nodes are taken out of service for an upgrade (J-UPGRADE-04): the four controls the Release has.
 * Worker concurrency and drain on or off are in every carried Lifecycle Manager; control plane concurrency
 * and the drain timeout since 0.3.1-e3p.9.
 */
export interface Rollout {
  /** Worker nodes upgraded at the same time */
  workerConcurrency: number;
  /** Control plane nodes upgraded at the same time */
  controlPlaneConcurrency: number;
  /** Nodes are drained before their upgrade (the Lifecycle Manager skips the drain of a role with one node unless drainEveryNode) */
  drain: boolean;
  /**
   * Drain also the only node of a role (the only control plane node, the only worker): Release field drainEveryNode,
   * Lifecycle Manager 0.3.1-e3p.21 and later. Left out (undefined) when off, so that options of a Release written before
   * stay what they were.
   */
  drainEveryNode?: boolean;
  /** Minutes a node is given to evict its workloads */
  drainTimeoutMinutes: number;
  /**
   * C72: time limit in minutes of the Kubernetes phase per node (Release field kubernetesNodeTimeout, Lifecycle Manager
   * 0.3.1-e3p.39 and later, C71); 0 = no limit. Left out (undefined, or '' from an emptied input) when not stated: the
   * field of the Release is then not touched, so a Lifecycle Manager without the field never gets it.
   */
  kubernetesNodeTimeoutMinutes?: number | '';
}

export const DEFAULT_ROLLOUT: Rollout = {
  workerConcurrency: 1, controlPlaneConcurrency: 1, drain: true, drainTimeoutMinutes: 15
};

/** Limits of the Kubernetes phase's time limit per node the Lifecycle Manager's webhook accepts (C71): 0 (none), or 1 min to 24 h. */
export const NODE_TIMEOUT_MINUTES = { min: 1, max: 1440 };

/** Whole minutes of a Go duration ("15m0s", "1h0m0s", "20m", "0s"); undefined when it is not a whole number of minutes. */
export function durationMinutes(text: any): number | undefined {
  const t = `${ text ?? '' }`.trim();
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);

  if (!t || !m) {
    return undefined;
  }
  const seconds = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);

  return seconds % 60 === 0 ? seconds / 60 : undefined;
}

/** Whether the time limit of the Kubernetes phase is stated in the options (not left to the Release as it is) */
function nodeTimeoutStated(r: Rollout): boolean {
  return r.kubernetesNodeTimeoutMinutes !== undefined && r.kubernetesNodeTimeoutMinutes !== null && `${ r.kubernetesNodeTimeoutMinutes }`.trim() !== '';
}

/** Limits of the drain timeout the Lifecycle Manager's webhook accepts: one minute to six hours. */
export const DRAIN_TIMEOUT_MINUTES = { min: 1, max: 360 };

/** How many of `controlPlaneNodes` can be away at once without etcd losing its quorum; never less than one. */
export function maxControlPlaneConcurrency(controlPlaneNodes: number): number {
  return Math.max(Math.floor((controlPlaneNodes - 1) / 2), 1);
}

export interface RolloutProblem {
  field: keyof Rollout;
  code: 'notANumber' | 'quorum' | 'moreThanWorkers' | 'range' | 'rangeOrOff';
  params: Record<string, any>;
}

/**
 * What is wrong with the rollout options before anything is sent. The webhook refuses the same values (the
 * quorum rule and the timeout range); more workers at once than the cluster has is accepted there and is
 * pointless, so it is said here. Node counts of 0 mean "not known" and skip the rules that need them.
 */
export function rolloutProblems(r: Rollout, controlPlaneNodes: number, workerNodes: number): RolloutProblem[] {
  const out: RolloutProblem[] = [];
  const whole = (n: any) => Number.isInteger(Number(n)) && Number(n) >= 1 && `${ n }`.trim() !== '';

  if (!whole(r.workerConcurrency)) {
    out.push({
      field: 'workerConcurrency', code: 'notANumber', params: {}
    });
  } else if (workerNodes > 0 && Number(r.workerConcurrency) > workerNodes) {
    out.push({
      field: 'workerConcurrency', code: 'moreThanWorkers', params: { count: workerNodes }
    });
  }
  if (!whole(r.controlPlaneConcurrency)) {
    out.push({
      field: 'controlPlaneConcurrency', code: 'notANumber', params: {}
    });
  } else if (controlPlaneNodes > 0 && Number(r.controlPlaneConcurrency) > maxControlPlaneConcurrency(controlPlaneNodes)) {
    out.push({
      field: 'controlPlaneConcurrency', code: 'quorum', params: { count: controlPlaneNodes, max: maxControlPlaneConcurrency(controlPlaneNodes) }
    });
  }
  if (!whole(r.drainTimeoutMinutes) || Number(r.drainTimeoutMinutes) < DRAIN_TIMEOUT_MINUTES.min || Number(r.drainTimeoutMinutes) > DRAIN_TIMEOUT_MINUTES.max) {
    out.push({
      field: 'drainTimeoutMinutes', code: 'range', params: { ...DRAIN_TIMEOUT_MINUTES }
    });
  }
  if (nodeTimeoutStated(r)) {
    const n = Number(r.kubernetesNodeTimeoutMinutes);

    if (!Number.isInteger(n) || (n !== 0 && (n < NODE_TIMEOUT_MINUTES.min || n > NODE_TIMEOUT_MINUTES.max))) {
      out.push({
        field: 'kubernetesNodeTimeoutMinutes', code: 'rangeOrOff', params: { ...NODE_TIMEOUT_MINUTES }
      });
    }
  }

  return out;
}

/** The rollout options a Release carries; defaults for what it does not state. */
export function rolloutOf(release: any): Rollout {
  const spec = release?.spec || {};
  const minutes = /^(\d+)m$/.exec(`${ spec.drainTimeout || '' }`) || /^(\d+)m0s$/.exec(`${ spec.drainTimeout || '' }`);
  const nodeTimeout = durationMinutes(spec.kubernetesNodeTimeout);

  return {
    workerConcurrency:       Number(spec.workerConcurrency) >= 1 ? Number(spec.workerConcurrency) : DEFAULT_ROLLOUT.workerConcurrency,
    controlPlaneConcurrency: Number(spec.controlPlaneConcurrency) >= 1 ? Number(spec.controlPlaneConcurrency) : DEFAULT_ROLLOUT.controlPlaneConcurrency,
    drain:                   spec.disableDrain !== true,
    drainTimeoutMinutes:     minutes ? Number(minutes[1]) : DEFAULT_ROLLOUT.drainTimeoutMinutes,
    ...(spec.drainEveryNode === true && spec.disableDrain !== true ? { drainEveryNode: true } : {}),
    ...(nodeTimeout !== undefined ? { kubernetesNodeTimeoutMinutes: nodeTimeout } : {}),
  };
}

/**
 * Options taken over from the cluster's Release, fitted to the cluster as it is now. The Release keeps the
 * options of its last upgrade; a pool that was scaled down since made "2 workers at the same time" an error that
 * kept Upgrade disabled until the options were opened and changed (RUN-D, finding 10). Values the user did not
 * type are lowered to what the cluster allows; `lowered` names the fields that were. Node counts of 0 mean
 * "not known" and change nothing.
 */
export function fitRollout(r: Rollout, controlPlaneNodes: number, workerNodes: number): { rollout: Rollout; lowered: { field: keyof Rollout; from: number; to: number }[] } {
  const rollout = { ...r };
  const lowered: { field: keyof Rollout; from: number; to: number }[] = [];
  const cpMax = maxControlPlaneConcurrency(controlPlaneNodes);

  if (workerNodes > 0 && Number(r.workerConcurrency) > workerNodes) {
    lowered.push({
      field: 'workerConcurrency', from: Number(r.workerConcurrency), to: workerNodes
    });
    rollout.workerConcurrency = workerNodes;
  }
  if (controlPlaneNodes > 0 && Number(r.controlPlaneConcurrency) > cpMax) {
    lowered.push({
      field: 'controlPlaneConcurrency', from: Number(r.controlPlaneConcurrency), to: cpMax
    });
    rollout.controlPlaneConcurrency = cpMax;
  }

  return { rollout, lowered };
}

export interface GiveUp {
  /** '' : nothing to give up (no upgrade waits before its start) */
  how: '' | 'setApplied' | 'delete';
  /** The release the upgrade was meant to reach */
  target: string;
  /** setApplied: the release that is applied and is set again */
  applied: string;
  /** setApplied: the merge patch */
  patch?: any;
}

/**
 * How the user gives up an upgrade that the Lifecycle Manager's checks hold before its start (failed, or no
 * verdict yet): nothing was changed on the cluster, and before Lifecycle Manager 0.3.1-e3p.13 such a Release could
 * neither be deleted nor set back (RUN-D, finding 2).
 *  - A release is applied: it is set again (version, and the repository it came from when the catalog knows it;
 *    otherwise the repository stays). The Lifecycle Manager then looks at the charts of that release only.
 *  - The Release is the cluster's first (nothing applied through it): it is deleted.
 * An upgrade that has started is not given up here.
 */
export function giveUp(release: any, known: ReleaseOption[] = []): GiveUp {
  const pf = clusterPreflight(release);
  const target = `${ release?.spec?.version || '' }`;
  const applied = appliedVersion(release);

  if (!release || !(pf.blocked || pf.pending) || pf.version !== target) {
    return {
      how: '', target, applied
    };
  }
  if (!applied) {
    return {
      how: 'delete', target, applied
    };
  }
  if (applied === target) {
    return {
      how: '', target, applied
    };
  }
  const entries = known.filter((k) => k.version === applied && !!k.registry);
  const registry = entries.find((k) => k.registry === release.spec?.registry)?.registry || entries[0]?.registry || release.spec?.registry;

  return {
    how: 'setApplied', target, applied, patch: { spec: { version: applied, registry } }
  };
}

/**
 * The spec fields for the rollout options. Only what differs from the defaults is written, so that a Release for
 * a Lifecycle Manager that does not know control plane concurrency or the drain timeout (before 0.3.1-e3p.9)
 * stays one it accepts as long as these two are left alone. A field the existing Release carries and the user
 * set back to its default is written as null (a merge patch removes it); a new Release simply leaves it out.
 */
export function rolloutSpec(r: Rollout, existing?: any): Record<string, any> {
  const had = existing?.spec || {};
  const out: Record<string, any> = {};
  const put = (key: string, value: any, isDefault: boolean) => {
    if (!isDefault) {
      out[key] = value;
    } else if (existing && had[key] !== undefined && had[key] !== null) {
      out[key] = null;
    }
  };

  put('workerConcurrency', Number(r.workerConcurrency), Number(r.workerConcurrency) === DEFAULT_ROLLOUT.workerConcurrency);
  put('controlPlaneConcurrency', Number(r.controlPlaneConcurrency), Number(r.controlPlaneConcurrency) === DEFAULT_ROLLOUT.controlPlaneConcurrency);
  put('disableDrain', true, r.drain);
  // Only with drain on: the webhook refuses drainEveryNode together with disableDrain
  put('drainEveryNode', true, !(r.drain && r.drainEveryNode));
  put('drainTimeout', `${ Number(r.drainTimeoutMinutes) }m`, Number(r.drainTimeoutMinutes) === DEFAULT_ROLLOUT.drainTimeoutMinutes);
  // C72: only when stated; 0 (no limit) is the default and removes the field, as the Lifecycle Manager reads both alike
  if (nodeTimeoutStated(r)) {
    put('kubernetesNodeTimeout', `${ Number(r.kubernetesNodeTimeoutMinutes) }m`, Number(r.kubernetesNodeTimeoutMinutes) === 0);
  }

  return out;
}

/**
 * The Release object the UI writes. `existing` is the cluster's Release when there is one (only one may exist).
 * `rollout` adds the rollout options (rolloutSpec); without it the object has the two fields it always had.
 */
export function buildRelease(clusterName: string, target: ReleaseRef, existing?: any, rollout?: Rollout): any {
  return {
    apiVersion: `${ RELEASE_API.group }/${ RELEASE_API.version }`,
    kind:       RELEASE_API.kind,
    metadata:   {
      name:      existing?.metadata?.name || `${ clusterName }-release`,
      namespace: existing?.metadata?.namespace || RELEASE_NAMESPACE,
    },
    spec: {
      version: target.version, registry: target.registry, ...(rollout ? rolloutSpec(rollout, existing) : {})
    },
  };
}

/**
 * An admission webhook that refuses an object answers HTTP 403, as the API server does for a missing right. The
 * two are told apart by the text: 'admission webhook "<name>" denied the request: <reason>'. (L2 finding 1: the
 * page read the Lifecycle Manager's refusal of a dry run as "missing right: create releases".)
 */
const WEBHOOK_DENIAL = /admission webhook "[^"]*" denied the request:?\s*/;

export function isWebhookRefusal(message: string): boolean {
  return WEBHOOK_DENIAL.test(`${ message || '' }`);
}

/** The webhook's own reason, without the API server's preamble; any other text unchanged. */
export function refusalReason(message: string): string {
  const text = `${ message || '' }`;
  const m = WEBHOOK_DENIAL.exec(text);

  return m ? text.slice(m.index + m[0].length).trim() || text : text;
}

/** HTTP 403 that really is a missing right: not a webhook's refusal. */
export function isMissingRight(status: number, message: string): boolean {
  return status === 403 && !isWebhookRefusal(message);
}

/**
 * The target the picker's text names. A whole manifest reference is taken as it is. A bare version takes the
 * repository of the cluster's Release, else the one the cluster was created from; and where neither is known
 * (a cluster with no Release whose origin is not recorded: L2 finding 2), the repository of the catalog entry
 * with that version when the known releases agree on one, or the one repository every known release shares.
 * null when the repository cannot be decided: the page then asks for the whole reference.
 */
export function targetFor(text: string, releaseRegistry: string, currentRegistry: string, known: ReleaseOption[]): ReleaseRef | null {
  const key = `${ text || '' }`.trim();

  if (!key) {
    return null;
  }
  const full = parseManifestRef(key);

  if (full && key.includes('/')) {
    return full;
  }
  const one = (list: ReleaseOption[]) => {
    const repos = [...new Set(list.map((k) => `${ k.registry || '' }`.replace(/^oci:\/\//, '').replace(/\/+$/, '')).filter((r) => !!r))];

    return repos.length === 1 ? repos[0] : '';
  };
  const registry = releaseRegistry || currentRegistry || one((known || []).filter((k) => k.version === key)) || one(known || []);

  return registry ? { registry, version: key } : null;
}

/** Annotation that asks the Lifecycle Manager (0.3.1-e3p.9 and later) to retry node upgrades it gave up */
export const RETRY_ANNOTATION = 'lifecycle.suse.com/retry-requested';

export interface UpgradeFailure {
  /** The upgrade is in a failed state */
  failed: boolean;
  /** Condition types with the reason Failed, in the order the phases run (PreflightPassed first) */
  phases: string[];
  /** The Lifecycle Manager's message of the first failed phase */
  message: string;
  /** Nodes on which an upgrade job failed (status.progress.failedNodes; empty with an older Lifecycle Manager) */
  nodes: string[];
  /** The Lifecycle Manager retries by itself: the message says a retry is in progress or follows */
  retrying: boolean;
  /** It gave up after its retries: nothing more happens until somebody asks for a retry */
  gaveUp: boolean;
  /** A retry was asked for (value of the annotation), '' when not */
  retryRequested: string;
  /**
   * C72: the Kubernetes phase failed because a node kept it waiting longer than the Release's time limit
   * (spec.kubernetesNodeTimeout, Lifecycle Manager 0.3.1-e3p.39, C71); null for every other failure and with an
   * older Lifecycle Manager, which never reports this.
   */
  nodeTimeout: NodeTimeout | null;
}

/** The Kubernetes phase waited longer than its limit for these nodes (from the Lifecycle Manager's message) */
export interface NodeTimeout {
  /** The limit as the Lifecycle Manager writes it (Go duration, e.g. "15m0s"); '' when the text did not say */
  limit: string;
  /** The nodes it waited for, by name */
  nodes: string[];
}

/** The mark of the Lifecycle Manager's message for a node that kept the Kubernetes phase waiting too long (C71) */
export const NODE_TIMEOUT_MARK = '(kubernetesNodeTimeout)';

/**
 * C72: reads the C71 message of a Kubernetes phase that failed at its time limit:
 * "The Kubernetes phase waited longer than its limit of 10m0s (kubernetesNodeTimeout) for: w1 (not ready; waited for
 * since ...); w2 (...). Nothing else is upgraded ...". null when the message is not of that kind.
 */
export function nodeTimeoutOf(message: string): NodeTimeout | null {
  const text = `${ message || '' }`;

  if (!text.includes(NODE_TIMEOUT_MARK)) {
    return null;
  }
  const limit = /limit of (\S+) \(kubernetesNodeTimeout\)/.exec(text)?.[1] || '';
  const list = /\(kubernetesNodeTimeout\) for: (.*?)\. Nothing else is upgraded/.exec(text)?.[1] || '';
  const nodes: string[] = [];
  let depth = 0;
  let current = '';

  // "name (why; since ...); name (...)": split at "; " outside the brackets
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];

    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    }
    if (ch === ';' && depth === 0) {
      nodes.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  nodes.push(current);

  return {
    limit,
    nodes: nodes.map((n) => n.trim().split(' (')[0].trim()).filter((n) => !!n),
  };
}

/**
 * What the page says about a failed upgrade (J-UPGRADE-06): which phase, on which nodes, why, and whether the
 * Lifecycle Manager is still trying. It retries a failed node upgrade three times by itself; "Giving up" in
 * the message is its signal that it stopped, and only then is a retry the user's to ask for.
 */
export function upgradeFailure(release: any): UpgradeFailure {
  const none: UpgradeFailure = {
    failed: false, phases: [], message: '', nodes: [], retrying: false, gaveUp: false, retryRequested: '', nodeTimeout: null
  };

  if (!release || !isObserved(release)) {
    return none;
  }
  const types = ['PreflightPassed', ...UPGRADE_PHASES];
  const all = types.map((t) => cond(release, t)).filter((c) => !!c && c.status !== 'True');
  const failedConds = all.filter((c) => c.reason === 'Failed');
  const messages = all.map((c) => `${ c.message || '' }`);
  const retrying = messages.some((m) => /^Retry \d+ of \d+ in progress|Retry \d+ of \d+ follows|^Retries started again/.test(m) || / Retry \d+ of \d+ follows/.test(m));
  const gaveUp = messages.some((m) => m.includes('Giving up'));

  if (!failedConds.length && !retrying) {
    return none;
  }
  const first = failedConds[0] || all.find((c) => /Retry \d+ of \d+|Retries started again/.test(`${ c.message || '' }`));
  const nodes = release?.status?.progress?.failedNodes;
  const k8s = failedConds.find((c) => c.type === 'KubernetesUpgraded');

  return {
    failed:         failedConds.length > 0,
    phases:         (failedConds.length ? failedConds : [first]).map((c) => `${ c.type }`),
    message:        `${ first?.message || '' }`,
    nodes:          (Array.isArray(nodes) ? nodes : []).map((n: any) => `${ n }`).filter((n: string) => !!n),
    retrying:       retrying && !gaveUp,
    gaveUp,
    retryRequested: `${ release?.metadata?.annotations?.[RETRY_ANNOTATION] || '' }`,
    nodeTimeout:    k8s ? nodeTimeoutOf(`${ k8s.message || '' }`) : null,
  };
}

/** The merge patch that asks for the retry: one annotation with the time as its value. */
export function retryPatch(now: Date = new Date()): any {
  return { metadata: { annotations: { [RETRY_ANNOTATION]: now.toISOString().replace(/\.\d+Z$/, 'Z') } } };
}

export interface NodeFacts {
  name: string;
  ready: boolean;
  cordoned: boolean;
  kubelet: string;
  osImage: string;
  kernel: string;
  roles: string;
}

export function nodeFacts(nodes: any[]): NodeFacts[] {
  return (nodes || []).map((n) => {
    const labels = n.metadata?.labels || {};
    const roles = Object.keys(labels).filter((l) => l.startsWith('node-role.kubernetes.io/') && labels[l] === 'true').map((l) => l.split('/')[1]).sort()
      .join(', ');

    return {
      name:     n.metadata?.name || '',
      ready:    (n.status?.conditions || []).some((c: any) => c.type === 'Ready' && c.status === 'True'),
      cordoned: n.spec?.unschedulable === true,
      kubelet:  n.status?.nodeInfo?.kubeletVersion || '',
      osImage:  n.status?.nodeInfo?.osImage || '',
      kernel:   n.status?.nodeInfo?.kernelVersion || '',
      roles:    roles || 'worker',
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export interface PreflightCheck {
  key: 'settled' | 'nodesReady' | 'noneCordoned' | 'noUpgradeRunning' | 'newer' | 'notWithdrawn' | 'accepted';
  /** null: could not be checked */
  passed: boolean | null;
  params: Record<string, any>;
}

/**
 * What can be checked before the Release is written, from what the user can read. `dryRunError` is the
 * API server's answer to a server-side dry run of the very object that would be written (the Lifecycle
 * Manager's admission webhook validates it): undefined = not run yet, '' = accepted.
 * `currentVersion` is the release the cluster was created from, used while no Release exists.
 * `readiness` is the state of upgradeReadiness(): 'waiting' blocks the upgrade, 'unknown' does not.
 * `catalogEntry` is the release catalog's entry for the target, whether it was selected or typed by hand
 * (pickedRelease): a withdrawn entry fails the check `notWithdrawn` with the reason its administrator gave,
 * so a withdrawn release cannot be started from this page (0.7.7; before, a typed one was only warned about).
 * undefined leaves the check out (callers from before 0.7.7), null means the catalog does not hold the target.
 */
export function preflight(nodes: NodeFacts[] | null, release: any, target: ReleaseRef | null, dryRunError?: string, currentVersion?: string, readiness?: ReadinessState, catalogEntry?: ReleaseOption | null): PreflightCheck[] {
  const notReady = (nodes || []).filter((n) => !n.ready).map((n) => n.name);
  const cordoned = (nodes || []).filter((n) => n.cordoned).map((n) => n.name);
  const state = upgradeState(release);
  // What the Lifecycle Manager applied; for a cluster it has not touched yet, what the cluster was created from
  const current = appliedVersion(release) || release?.spec?.version || currentVersion || '';
  const cmp = target && current ? compareVersions(target.version, current) : NaN;

  // Rancher's changes after the import are finished (upgradeReadiness). Left out when the caller does not say.
  const settled: PreflightCheck[] = readiness === undefined ? [] : [{
    key: 'settled', passed: readiness === 'ready' ? true : (readiness === 'waiting' ? false : null), params: {}
  }];

  // Withdrawn in the release catalog: refused here, with the reason. A target the catalog does not hold cannot
  // be judged here; the Lifecycle Manager refuses a release withdrawn in its registry (the check `accepted`).
  const reason = `${ catalogEntry?.withdrawnReason || '' }`.trim();
  const notWithdrawn: PreflightCheck[] = catalogEntry === undefined ? [] : [{
    key:    'notWithdrawn',
    passed: catalogEntry === null ? null : !catalogEntry.withdrawn,
    params: {
      version: target?.version || '', reason: reason && !/[.!?]$/.test(reason) ? `${ reason }.` : reason, hasReason: reason ? 'yes' : 'no'
    }
  }];

  return [
    ...settled,
    {
      key: 'nodesReady', passed: nodes ? notReady.length === 0 && nodes.length > 0 : null, params: { nodes: notReady.join(', '), count: (nodes || []).length }
    },
    {
      key: 'noneCordoned', passed: nodes ? cordoned.length === 0 : null, params: { nodes: cordoned.join(', ') }
    },
    {
      key: 'noUpgradeRunning', passed: !['inProgress', 'pending'].includes(state), params: { version: release?.spec?.version || '' }
    },
    {
      key: 'newer', passed: !target ? null : (!current ? true : (Number.isNaN(cmp) ? null : cmp > 0)), params: { target: target?.version || '', current }
    },
    ...notWithdrawn,
    {
      key: 'accepted', passed: dryRunError === undefined ? null : dryRunError === '', params: { error: dryRunError || '' }
    },
  ];
}

/** The upgrade may be started when nothing failed and the dry run was accepted. Unknown checks do not block. */
export function preflightPassed(checks: PreflightCheck[]): boolean {
  return checks.every((c) => c.passed !== false) && checks.find((c) => c.key === 'accepted')?.passed === true;
}

export type ClusterCheckState = 'Passed' | 'Failed' | 'Unknown' | 'Pending';

export interface ClusterCheck {
  /** UpgradePath, RegistryReachable or NodeDiskSpace (names of the Lifecycle Manager) */
  name: string;
  state: ClusterCheckState;
  /** The Lifecycle Manager's own sentence: what was checked and, when failed, what is wrong */
  message: string;
}

export interface ClusterPreflight {
  /** The Release carries the outcome of the Lifecycle Manager's checks for its current spec */
  present: boolean;
  /** Release version the checks were made for */
  version: string;
  /** No check failed. The upgrade does not start while this is false. */
  passed: boolean;
  /** A check failed: nothing was changed, the checks are repeated and the upgrade starts when they pass */
  blocked: boolean;
  /** No check failed and at least one has no verdict yet (0.3.1-e3p.11: free disk space is read twice): the upgrade waits */
  pending: boolean;
  checkedAt: string;
  checks: ClusterCheck[];
  /** The message of the PreflightPassed condition: the failed checks in one sentence */
  summary: string;
}

/**
 * The checks the Lifecycle Manager itself made before the upgrade (Release status.preflight and the condition
 * PreflightPassed; Lifecycle Manager 0.3.1-e3p.8 and later): valid upgrade path, registry reachable, free disk
 * space on the nodes. They run in the cluster after the Release is written and before anything is changed, and
 * are readable through the Kubernetes API by whoever started the upgrade. `present` is false for an older
 * Lifecycle Manager, for a change of chart values (no node is visited, no check is made), and while the status
 * still describes the spec before the last edit.
 */
export function clusterPreflight(release: any): ClusterPreflight {
  const none: ClusterPreflight = {
    present: false, version: '', passed: false, blocked: false, pending: false, checkedAt: '', checks: [], summary: ''
  };
  const pf = release?.status?.preflight;

  if (!pf || !isObserved(release) || `${ pf.version || '' }` !== `${ release?.spec?.version || '' }`) {
    return none;
  }
  const states: ClusterCheckState[] = ['Passed', 'Failed', 'Unknown', 'Pending'];
  const checks: ClusterCheck[] = (Array.isArray(pf.checks) ? pf.checks : []).filter((c: any) => !!c?.name).map((c: any) => ({
    name:    `${ c.name }`,
    state:   states.includes(c.state) ? c.state : 'Unknown',
    message: `${ c.message || '' }`,
  }));
  const passed = pf.passed === true;

  return {
    present:   true,
    version:   `${ pf.version }`,
    passed,
    // Applied already: the checks belong to an upgrade that is over
    blocked:   !passed && upgradeState(release) !== 'applied' && checks.some((c) => c.state === 'Failed'),
    pending:   !passed && upgradeState(release) !== 'applied' && !checks.some((c) => c.state === 'Failed') && checks.some((c) => c.state === 'Pending'),
    checkedAt: `${ pf.checkedAt || '' }`,
    checks,
    summary:   `${ cond(release, 'PreflightPassed')?.message || '' }`,
  };
}

export interface CatchUp {
  /** Nodes are being brought to a release that is applied already */
  present: boolean;
  nodes: string[];
  /** What is being done about them, in the Lifecycle Manager's words */
  message: string;
  failed: boolean;
  since: string;
}

/**
 * Machines that joined after the release was applied and do not run it yet (Release status.catchUp, Lifecycle
 * Manager 0.3.1-e3p.11). It is the state of those machines: the upgrade stays applied and its progress stays at
 * 100. Before 0.3.1-e3p.11 such a machine took the Release back to "in progress, 99%".
 */
export function catchUp(release: any): CatchUp {
  const c = release?.status?.catchUp;

  if (!c || !isObserved(release)) {
    return {
      present: false, nodes: [], message: '', failed: false, since: ''
    };
  }

  return {
    present: true,
    nodes:   (Array.isArray(c.nodes) ? c.nodes : []).map((n: any) => `${ n }`).filter((n: string) => !!n),
    message: `${ c.message || '' }`,
    failed:  c.failed === true,
    since:   `${ c.since || '' }`,
  };
}

export interface FailedAttempt {
  node: string;
  plan: string;
  pod: string;
  /** '' when the pod failed as a whole (its node went away) */
  container: string;
  /** null when no container reported one */
  exitCode: number | null;
  reason: string;
  message: string;
  at: string;
}

/**
 * Attempts of upgrade jobs that ended without success (Release status.failedAttempts, Lifecycle Manager
 * 0.3.1-e3p.13), the newest first. Such an attempt is not a failed upgrade: the job starts again by itself. Before,
 * a node that lost power during its upgrade was reported nowhere, and the pods were gone at the end (RUN-D).
 */
export function failedAttempts(release: any): FailedAttempt[] {
  const list = release?.status?.failedAttempts;

  if (!Array.isArray(list) || !isObserved(release)) {
    return [];
  }

  return list.filter((a: any) => !!a?.node).map((a: any) => ({
    node:      `${ a.node }`,
    plan:      `${ a.plan || '' }`,
    pod:       `${ a.pod || '' }`,
    container: `${ a.container || '' }`,
    exitCode:  Number.isInteger(a.exitCode) ? a.exitCode : null,
    reason:    `${ a.reason || '' }`,
    message:   `${ a.message || '' }`,
    at:        `${ a.at || '' }`,
  })).reverse();
}

export interface TrialFallback {
  node: string;
  /** The upgrade phase in which the node fell back ("OS") */
  phase: string;
  plan: string;
  message: string;
  at: string;
}

/**
 * Nodes that fell back from the trial boot of their new operating system to the snapshot they ran before
 * (Release status.trialFallbacks, Lifecycle Manager 0.3.1-e3p.23, C58). Such a node stops the upgrade; it runs its
 * previous operating system. Empty for a Release that has none or whose status is not for its current spec.
 */
export function trialFallbacks(release: any): TrialFallback[] {
  const list = release?.status?.trialFallbacks;

  if (!Array.isArray(list) || !isObserved(release)) {
    return [];
  }

  return list.filter((f: any) => !!f?.node).map((f: any) => ({
    node:    `${ f.node }`,
    phase:   `${ f.phase || '' }`,
    plan:    `${ f.plan || '' }`,
    message: `${ f.message || '' }`.replace(/^ELEMENTAL-TRIAL-FALLBACK:\s*/, ''),
    at:      `${ f.at || '' }`,
  }));
}

export interface ReleaseProgress {
  /** The Release carries a progress value for its current spec */
  present: boolean;
  /** 0 to 100; 100 only when the release is applied */
  percent: number;
  nodesUpgraded: number;
  nodesTotal: number;
  /** Preflight, LCM, ManifestResolved, PriorityHelmCharts, OS, Kubernetes, HelmCharts or Done */
  phase: string;
  /** Nodes an upgrade job is running on right now */
  currentNodes: string[];
}

/**
 * How far the upgrade has come, as the Lifecycle Manager states it (Release status.progress; 0.3.1-e3p.8 and
 * later): a percent and "n of m nodes". The page shows this value and computes none of its own, so the page,
 * the API and the parity harness's sampler read the same number. The Lifecycle Manager does not let it go
 * back within one generation of the Release. `present` is false for an older Lifecycle Manager and while the
 * status still describes the spec before the last edit.
 */
export function releaseProgress(release: any): ReleaseProgress {
  const p = release?.status?.progress;
  const whole = (n: any) => (Number.isFinite(Number(n)) ? Math.max(0, Math.trunc(Number(n))) : 0);

  if (!p || !isObserved(release) || !Number.isFinite(Number(p.percent))) {
    return {
      present: false, percent: 0, nodesUpgraded: 0, nodesTotal: 0, phase: '', currentNodes: []
    };
  }

  return {
    present:       true,
    percent:       Math.min(100, whole(p.percent)),
    nodesUpgraded: whole(p.nodesUpgraded),
    nodesTotal:    whole(p.nodesTotal),
    phase:         `${ p.phase || '' }`,
    currentNodes:  (Array.isArray(p.currentNodes) ? p.currentNodes : []).map((n: any) => `${ n }`).filter((n: string) => !!n),
  };
}

export interface RunningVersion {
  version: string;
  /** How many nodes run it */
  nodes: number;
}

/** Distinct Kubernetes versions out of one kubelet version per node, newest first. Empty entries are ignored. */
export function runningKubernetes(kubelets: string[]): RunningVersion[] {
  const count: Record<string, number> = {};

  (kubelets || []).filter((k) => !!k).forEach((k) => {
    count[k] = (count[k] || 0) + 1;
  });

  return Object.keys(count).map((version) => ({ version, nodes: count[version] })).sort((a, b) => {
    const cmp = compareVersions(b.version.split('+')[0], a.version.split('+')[0]);

    return Number.isNaN(cmp) || cmp === 0 ? b.version.localeCompare(a.version) : cmp;
  });
}

export interface MachineVersion {
  /** Pool the machine belongs to */
  pool: string;
  /** Name of the machine's node; '' while it has none */
  node: string;
  /** Kubernetes version Cluster API reports for the machine's node; '' when not reported */
  kubelet: string;
}

/**
 * Kubernetes versions that really run, per pool and for the whole cluster. An in-place upgrade by the
 * Lifecycle Manager changes the nodes and not the Cluster API objects, so `spec.version` of the control
 * plane and of the machine deployments keeps naming the version the cluster was created with.
 * The node's own word (`nodeKubelet`, read from the workload cluster) wins over the copy Cluster API
 * keeps in the Machine status, which is refreshed less often.
 */
export function runningByPool(machines: MachineVersion[], nodeKubelet: Record<string, string> | null): { all: RunningVersion[]; pools: Record<string, RunningVersion[]> } {
  const byPool: Record<string, string[]> = {};
  const all: string[] = [];

  (machines || []).forEach((m) => {
    const v = (m.node && nodeKubelet?.[m.node]) || m.kubelet || '';

    if (v) {
      (byPool[m.pool] = byPool[m.pool] || []).push(v);
      all.push(v);
    }
  });
  const pools: Record<string, RunningVersion[]> = {};

  Object.keys(byPool).forEach((p) => {
    pools[p] = runningKubernetes(byPool[p]);
  });

  // Without machines (not listable for the user) the nodes alone still say what the cluster runs
  return { all: runningKubernetes(all.length ? all : Object.values(nodeKubelet || {})), pools };
}

// ---- Ready for an upgrade: Rancher's changes to a freshly imported cluster are finished ----

/** Rancher setting that names the chart version of the system upgrade controller Rancher installs in every imported cluster. */
export const SUC_CHART_SETTING = 'system-upgrade-controller-chart-version';
/** Where Rancher and the Elemental release install the system upgrade controller, and where its Plans live. */
export const SUC_NAMESPACE = 'cattle-system';
export const SUC_NAME = 'system-upgrade-controller';
/** Label Rancher's catalog puts on a Helm release it installed from one of its chart repositories (seen: rancher-charts). */
export const RANCHER_REPO_LABEL = 'catalog.cattle.io/cluster-repo-name';

export type ReadinessState = 'ready' | 'waiting' | 'unknown';

/**
 * What the page read. For each: `undefined` = could not be read (refused, or the request failed),
 * `null` = read, and it does not exist.
 */
export interface ReadinessFacts {
  /** Value of the Rancher setting SUC_CHART_SETTING on the management cluster */
  wantedChart: string | null | undefined;
  /** Helm release of the controller in the workload cluster, as Rancher's catalog shows it: apps.catalog.cattle.io cattle-system/system-upgrade-controller */
  app: any | null | undefined;
  /** Deployment cattle-system/system-upgrade-controller in the workload cluster */
  deployment: any | null | undefined;
  /** plans.upgrade.cattle.io in cattle-system of the workload cluster */
  plans: any[] | undefined;
  /**
   * Does the workload cluster serve the Release API? false right after the first boot: the release installs
   * its Lifecycle Manager as one of its applications, a few minutes after the nodes are up. Left out
   * (undefined) when the caller did not ask.
   */
  releaseApi?: boolean | undefined;
  /** Nodes of the workload cluster (raw objects), to see whether every node a Plan selects has got it. Optional. */
  nodes?: any[] | null;
  /**
   * catchUp() of the cluster's Release. While machines are brought to the applied release the Lifecycle Manager
   * has plans open, and they are its work, not Rancher's set-up (RUN-D, finding 8). Optional.
   */
  catchUp?: CatchUp;
}

export interface ReadinessCheck {
  key: 'lifecycleManager' | 'chart' | 'controller' | 'plans';
  /** null: could not be checked */
  passed: boolean | null;
  /** Variant of the text to show */
  code: string;
  params: Record<string, any>;
}

export interface Readiness {
  state: ReadinessState;
  checks: ReadinessCheck[];
  /**
   * Why the state is 'waiting': 'catchUp' when the only thing in the way is the Lifecycle Manager bringing
   * machines that joined later to the applied release (0.7.11); 'upgrade' when the only thing in the way is plans
   * of the Lifecycle Manager itself (names starting with "elemental-") left open by an upgrade that stopped, for
   * instance at a node that fell back from its trial boot (C59, L54); else 'setup' (Rancher setting up its agent and
   * upgrade controller, on an imported cluster and on one Rancher created alike).
   */
  because?: 'setup' | 'catchUp' | 'upgrade';
}

/**
 * Is the cluster ready for an upgrade by the Lifecycle Manager?
 *
 * Rancher changes a cluster for some minutes after it has imported it and already shows it as ready:
 * it replaces the system upgrade controller the Elemental release installed with the chart version of its
 * own setting, and it installs its node agent with a Plan of that controller. The Lifecycle Manager runs
 * every step of an upgrade as Plans of the same controller and, on a cluster with Rancher's agent, leaves
 * the controller to Rancher. An upgrade started before Rancher is done runs on the old controller (whose
 * kubectl image may not fit the cluster's Kubernetes: cordon and drain fail) and has the controller
 * replaced under it. Ready therefore means, all read from what the cluster's owner can read:
 *
 *  1. chart:      the Helm release of the controller has the chart version of Rancher's setting, was installed
 *                 by Rancher from one of its chart repositories (RANCHER_REPO_LABEL) and is deployed. A release
 *                 with the right version that Rancher did not install (a cluster created from an Elemental
 *                 release that ships the same chart version) is unknown: whether Rancher still replaces
 *                 it cannot be read;
 *  2. controller: its Deployment is rolled out (the generation is observed, every replica updated and available);
 *  3. plans:      no Plan in the controller's namespace is being applied to a node, every Plan that has
 *                 been evaluated is complete, and every node a Plan selects carries the Plan's label with
 *                 its latest hash, which is how the controller marks a node it is done with (Rancher's
 *                 node agent Plan is the one that matters; a node that has just joined has no label yet).
 *
 * A check before these, when the caller says whether the cluster serves the Release API: the release's
 * Lifecycle Manager is installed (it arrives a few minutes after the first boot; without it nothing
 * can be upgraded at all).
 *
 * One of them false: waiting. All true: ready. Otherwise (something could not be read): unknown, which
 * warns and does not block.
 */
/** Label the system upgrade controller puts on a node it has applied a Plan to; the value is the Plan's latest hash. */
export const PLAN_LABEL_PREFIX = 'plan.upgrade.cattle.io/';

/** Does a label selector (matchLabels, matchExpressions) select these labels? null: it uses something this page does not know. */
export function selects(selector: any, labels: Record<string, string>): boolean | null {
  if (!selector) {
    return null;
  }
  for (const [k, v] of Object.entries(selector.matchLabels || {})) {
    if (labels[k] !== v) {
      return false;
    }
  }
  for (const e of selector.matchExpressions || []) {
    const has = e.key in labels;
    const among = has && (e.values || []).includes(labels[e.key]);

    switch (e.operator) {
    case 'In':
      if (!among) {
        return false;
      }
      break;
    case 'NotIn':
      if (among) {
        return false;
      }
      break;
    case 'Exists':
      if (!has) {
        return false;
      }
      break;
    case 'DoesNotExist':
      if (has) {
        return false;
      }
      break;
    default:
      return null;
    }
  }

  return true;
}

/** Names of the nodes a Plan selects that the controller has not marked as done with the Plan's latest hash. */
export function planPendingNodes(plan: any, nodes?: any[] | null): string[] {
  const hash = plan?.status?.latestHash;
  const name = plan?.metadata?.name;

  if (!nodes || !hash || !name) {
    return [];
  }

  return nodes.filter((n) => {
    const labels = n.metadata?.labels || {};

    return selects(plan.spec?.nodeSelector, labels) === true && labels[`${ PLAN_LABEL_PREFIX }${ name }`] !== hash;
  }).map((n) => `${ n.metadata?.name }`);
}

/** Plans of the Lifecycle Manager (OS, Kubernetes, pre-pull, node probe) are named so; Rancher's are not. */
export const LCM_PLAN_PREFIX = 'elemental-';

export function upgradeReadiness(f: ReadinessFacts): Readiness {
  const checks: ReadinessCheck[] = [];

  if (f.releaseApi !== undefined) {
    checks.push({
      key: 'lifecycleManager', passed: f.releaseApi, code: f.releaseApi ? 'ok' : 'missing', params: {}
    });
  }
  const have = f.app?.spec?.chart?.metadata?.version || '';
  const state = f.app?.status?.summary?.state || f.app?.spec?.info?.status || '';
  const want = f.wantedChart || '';

  if (f.app === undefined || f.wantedChart === undefined || (f.app && !have)) {
    checks.push({
      key: 'chart', passed: null, code: f.wantedChart === undefined ? 'noSetting' : 'unread', params: { have, want }
    });
  } else if (!want) {
    // Rancher installs no controller of its own (setting empty): nothing will be replaced
    checks.push({
      key: 'chart', passed: true, code: 'notManaged', params: { have, want }
    });
  } else if (f.app === null) {
    checks.push({
      key: 'chart', passed: false, code: 'missing', params: { have, want }
    });
  } else {
    const repo = f.app.metadata?.labels?.[RANCHER_REPO_LABEL] || '';
    const params = {
      have, want, state, repo
    };
    let passed: boolean | null = false;
    let code = 'other';

    if (have === want) {
      passed = state === 'deployed' ? (repo ? true : null) : false;
      code = state === 'deployed' ? (repo ? 'ok' : 'notByRancher') : 'notDeployed';
    }
    checks.push({
      key: 'chart', passed, code, params
    });
  }

  if (f.deployment === undefined) {
    checks.push({
      key: 'controller', passed: null, code: 'unread', params: {}
    });
  } else if (f.deployment === null) {
    checks.push({
      key: 'controller', passed: false, code: 'missing', params: {}
    });
  } else {
    const d = f.deployment;
    const replicas = d.spec?.replicas ?? 1;
    const st = d.status || {};
    const ok = replicas > 0 && (st.observedGeneration || 0) >= (d.metadata?.generation || 0) && (st.updatedReplicas || 0) === replicas && (st.availableReplicas || 0) === replicas && (st.replicas || 0) === replicas;

    checks.push({
      key:    'controller',
      passed: ok,
      code:   ok ? 'ok' : 'rollingOut',
      params: {
        image: d.spec?.template?.spec?.containers?.[0]?.image || '', ready: st.availableReplicas || 0, replicas
      },
    });
  }

  if (f.plans === undefined) {
    checks.push({
      key: 'plans', passed: null, code: 'unread', params: {}
    });
  } else {
    const waiting: string[] = [];
    let othersOpen = false;

    f.plans.forEach((p) => {
      const name = `${ p.metadata?.name }`;
      const applying: string[] = p.status?.applying || [];
      const open = (p.status?.conditions || []).some((c: any) => c.type === 'Complete' && c.status !== 'True');
      // Nodes the Plan selects that do not carry its label with its latest hash: the controller has not
      // applied the Plan to them yet (a node that has just joined), although the Plan may say Complete
      const pending = applying.length ? [] : planPendingNodes(p, f.nodes);
      const on = [...applying, ...pending].join(', ');

      if (applying.length || open || pending.length) {
        waiting.push(on ? `${ name } (${ on })` : name);
        othersOpen = othersOpen || !name.startsWith(LCM_PLAN_PREFIX);
      }
    });

    if (f.catchUp?.present) {
      // Open plans are the catch-up of the applied release: said as that. An upgrade waits for it either way.
      checks.push({
        key:    'plans',
        passed: false,
        code:   f.catchUp.failed ? 'catchUpFailed' : 'catchUp',
        params: {
          plans: waiting.join('; '), count: f.plans.length, nodes: f.catchUp.nodes.join(', '), nodeCount: f.catchUp.nodes.length
        }
      });
    } else {
      // C59 (L54): only plans of the Lifecycle Manager are open and no upgrade runs (the page asks only then): an
      // upgrade that stopped left them, not Rancher's set-up
      const code = waiting.length === 0 ? 'ok' : (othersOpen ? 'applying' : 'lcmOpen');

      checks.push({
        key: 'plans', passed: waiting.length === 0, code, params: { plans: waiting.join('; '), count: f.plans.length }
      });
    }
  }

  const all = checks.map((c) => c.passed);
  const verdict: ReadinessState = all.includes(false) ? 'waiting' : (all.every((x) => x === true) ? 'ready' : 'unknown');
  const failing = checks.filter((c) => c.passed === false);

  let because: Readiness['because'];

  if (verdict === 'waiting') {
    because = 'setup';
    if (failing.every((c) => c.key === 'plans' && c.code.startsWith('catchUp'))) {
      because = 'catchUp';
    } else if (failing.every((c) => c.key === 'plans' && c.code === 'lcmOpen')) {
      because = 'upgrade';
    }
  }

  return {
    state: verdict, checks, because
  };
}

/**
 * What the release picker holds, as text. A release chosen from the list arrives as its manifest reference;
 * a typed one arrives as text when the list is empty, and as an object `{ label: <typed> }` when the list
 * has entries (the select then builds an option out of what was typed).
 */
export function pickedText(value: any): string {
  const v = value && typeof value === 'object' ? (value.value ?? value.label ?? '') : (value ?? '');

  return `${ v }`.trim();
}

/**
 * C59 (L54): the key of the note under the failed attempts. While the upgrade runs the job starts again by itself;
 * after it, each was tried again, except when a node fell back from its trial boot: then the upgrade stopped there and
 * nothing was tried again by itself.
 */
export function failedAttemptsNote(upgradeRunning: boolean, fallbacks: number): string {
  if (upgradeRunning) {
    return 'elemental3.failedAttempts.running';
  }

  return fallbacks > 0 ? 'elemental3.failedAttempts.overFallback' : 'elemental3.failedAttempts.over';
}
