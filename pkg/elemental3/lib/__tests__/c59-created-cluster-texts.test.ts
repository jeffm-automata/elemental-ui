/**
 * C59: the texts L54 found wrong on a Rancher-created cluster whose upgrade stopped at a node that fell back from its
 * trial boot, and the retry of that node on request (Lifecycle Manager 0.3.1-e3p.24).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { failedAttemptsNote, preflight, upgradeReadiness } from '../release';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const l10n: any = (yaml.load(read('l10n', 'en-us.yaml')) as any).elemental3;
const page = read('pages', 'ClusterDetail.vue');

// Rancher's controller is settled (chart of its setting, rolled out); what is open is the upgrade's own worker plan (L54 U2)
const settled = {
  wantedChart: '110.0.0',
  app:         {
    metadata: { labels: { 'catalog.cattle.io/cluster-repo-name': 'rancher-charts' } }, spec: { chart: { metadata: { version: '110.0.0' } } }, status: { summary: { state: 'deployed' } }
  },
  deployment: {
    metadata: { generation: 1 },
    spec:     { replicas: 1, template: { spec: { containers: [{ image: 'rancher/system-upgrade-controller:v0.20.1' }] } } },
    status:   {
      observedGeneration: 1, updatedReplicas: 1, availableReplicas: 1, replicas: 1
    }
  },
  releaseApi: true,
};
const workerPlan = {
  metadata: { name: 'elemental-os-worker-16-1-79-91-e3p-4' },
  status:   { applying: ['e3p-l54-c1-md-0-hdsp2-zjf4c'], conditions: [{ type: 'Complete', status: 'False' }] }
};

describe('(a) the readiness panel names the stopped upgrade, not an imported cluster being set up', () => {
  it('says the plans of the Lifecycle Manager are open when only they are in the way', () => {
    const r = upgradeReadiness({ ...settled, plans: [workerPlan] });

    expect(r.state).toBe('waiting');
    expect(r.because).toBe('upgrade');
    expect(r.checks.find((c) => c.key === 'plans')).toMatchObject({
      passed: false, code: 'lcmOpen', params: { plans: 'elemental-os-worker-16-1-79-91-e3p-4 (e3p-l54-c1-md-0-hdsp2-zjf4c)' }
    });
    expect(l10n.readiness.title.upgrade).toMatch(/last upgrade stopped/);
    expect(l10n.readiness.explain.upgrade).toMatch(/not Rancher's set-up/);
    expect(l10n.readiness.plans.lcmOpen).toContain('{plans}');
  });

  it('keeps Rancher\'s set-up as the reason when Rancher\'s plan or controller is in the way too', () => {
    const rancherPlan = { metadata: { name: 'system-agent-upgrader' }, status: { applying: ['n1'] } };

    expect(upgradeReadiness({ ...settled, plans: [workerPlan, rancherPlan] }).because).toBe('setup');
    expect(upgradeReadiness({
      ...settled, deployment: null, plans: [workerPlan]
    }).because).toBe('setup');
    expect(upgradeReadiness({ ...settled, plans: [] }).state).toBe('ready');
  });

  it('no text of the panel or the checks calls a cluster "the imported cluster": it fits a created one', () => {
    const texts = [l10n.readiness.title.waiting, l10n.readiness.explain.waiting, l10n.preflight.settled.failed];

    for (const t of texts) {
      expect(t).not.toMatch(/the imported cluster/);
    }
    expect(l10n.readiness.explain.waiting).toMatch(/created by Rancher/);
    expect(l10n.preflight.settled.failed).toMatch(/upgrade \{Plans of the Lifecycle Manager are still open/);
  });

  it('the page takes the reason "upgrade" for the title, the explanation and the pre-flight row', () => {
    expect(page).toMatch(/because === 'catchUp' \|\| this\.readiness\.because === 'upgrade'/);
    expect(page).toMatch(/\['catchUp', 'upgrade'\]\.includes\(this\.readinessText\)/);
    expect(preflight(null, null, null, undefined, undefined, 'waiting').find((c) => c.key === 'settled')?.passed).toBe(false);
  });
});

describe('(b) the attempts note does not claim retries after a fallback', () => {
  it('chooses the note by what happened', () => {
    expect(failedAttemptsNote(true, 0)).toBe('elemental3.failedAttempts.running');
    expect(failedAttemptsNote(false, 0)).toBe('elemental3.failedAttempts.over');
    expect(failedAttemptsNote(false, 1)).toBe('elemental3.failedAttempts.overFallback');
  });

  it('the fallback texts say that nothing was tried again by itself', () => {
    expect(l10n.failedAttempts.overFallback).toMatch(/Not tried again/);
    expect(l10n.failedAttempts.overFallback).not.toMatch(/tried again by itself/);
    expect(l10n.failure.noteFallback).toMatch(/not retried by itself/);
    expect(l10n.failure.noteFallback).not.toMatch(/three times/);
    expect(page).toMatch(/v-if="lcmTrialFallbacks\.length"\s+class="text-muted e3-small mt-5 mb-5"\s+>\s+\{\{ t\('elemental3\.failure\.noteFallback'/);
    expect(page).toContain('{{ t(attemptsNote) }}');
  });
});

describe('(e) the fallback banner offers the retry on request, with a plain warning', () => {
  it('has a retry button that asks for the retry of the Release, and the warning beside it', () => {
    const banner = page.slice(page.indexOf('data-testid="elemental3-trial-fallbacks"'), page.indexOf('data-testid="elemental3-failed-attempts"'));

    expect(banner).toContain('data-testid="elemental3-trial-fallback-retry"');
    expect(banner).toContain('@click="retryUpgrade"');
    expect(banner).toContain("t('elemental3.trialFallback.retryWarning', {}, true)");
    expect(banner).toContain('v-if="!upgradeRunning"');
    expect(l10n.trialFallback.retryWarning).toMatch(/falls back again/);
    expect(l10n.trialFallback.retryWarning).toMatch(/0\.3\.1-e3p\.24/);
    expect(l10n.trialFallback.next).not.toMatch(/does not offer/);
  });
});

describe('version', () => {
  it('is 0.7.23', () => {
    expect(JSON.parse(read('package.json')).version).toBe('0.7.23');
  });
});
