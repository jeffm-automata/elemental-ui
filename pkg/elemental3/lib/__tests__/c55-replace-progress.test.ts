/**
 * C55 (L49 findings 2 and 3): the progress line of an upgrade by replacement counts NEW machines of the target, not
 * machines of the target's Kubernetes version; the text of the plan states the order Cluster API really follows.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { replaceOrder, replacementProgress } from '../topology';

const OLD_IMAGE = 'agents/e3p-l49-e3-start';
const NEW_IMAGE = 'agents/e3p-l49-e3-target';
const VERSION = 'v1.37.2+rke2r1';

const cluster = (image = NEW_IMAGE, version = VERSION, conditions: any[] = [
  {
    type: 'TopologyReconciled', status: 'False', message: 'Control plane is rolling out'
  }, { type: 'RollingOut', status: 'True' }
]) => ({
  metadata: { name: 'c1', namespace: 'e3p-t2-4' },
  spec:     {
    topology: {
      class: 'elemental3-harvester', version, variables: [{ name: 'image', value: image }]
    }
  },
  status: { conditions },
});

const template = (name: string, image: string, created: string) => ({
  metadata: { name, creationTimestamp: created },
  spec:     { template: { spec: { volumes: [{ imageName: image, volumeSize: '40Gi' }] } } },
});

const machine = (name: string, created: string, extra: { deployment?: string; version?: string; deleting?: boolean } = {}) => ({
  metadata: {
    name,
    creationTimestamp: created,
    labels:            extra.deployment ? { 'cluster.x-k8s.io/deployment-name': extra.deployment } : { 'cluster.x-k8s.io/control-plane': '' },
    ...(extra.deleting ? { deletionTimestamp: '2026-12-25T13:20:00Z' } : {}),
  },
  spec: { version: extra.version || VERSION },
});

// The Cluster was changed at 13:09: Cluster API made new templates (rotation) and pointed the pools at them
const templates = {
  'c1-cp-old': template('c1-cp-old', OLD_IMAGE, '2026-12-25T12:36:00Z'),
  'c1-cp-new': template('c1-cp-new', NEW_IMAGE, '2026-12-25T13:09:30Z'),
  'c1-md-old': template('c1-md-old', OLD_IMAGE, '2026-12-25T12:36:00Z'),
  'c1-md-new': template('c1-md-new', NEW_IMAGE, '2026-12-25T13:09:31Z'),
};
const pools = (cpTemplate = 'c1-cp-new', mdTemplate = 'c1-md-new') => ({
  controlPlane:       { spec: { machineTemplate: { spec: { infrastructureRef: { name: cpTemplate } } } } },
  machineDeployments: [{ metadata: { name: 'c1-md-0' }, spec: { template: { spec: { infrastructureRef: { name: mdTemplate } } } } }],
  templates,
});
const oldMachines = [machine('cp-a', '2026-12-25T12:37:34Z'), machine('cp-b', '2026-12-25T12:44:00Z'), machine('cp-c', '2026-12-25T12:46:00Z')];

describe('replacementProgress: counted by machine, not by Kubernetes version (L49, finding 2)', () => {
  it('a same-version replacement that has just started: the surge machine exists, none is replaced yet', () => {
    // L49 at 13:09:37: the first new machine (surge 1) counts, the 3 old machines of the same version do not
    const surge = machine('cp-d', '2026-12-25T13:09:37Z');

    expect(replacementProgress(cluster(), [...oldMachines, surge], pools())).toStrictEqual({
      done: false, replaced: 1, total: 4, message: 'Control plane is rolling out', by: 'machine', image: NEW_IMAGE
    });
    // before the surge machine: 0 of 3, where the version count said 3 of 3
    expect(replacementProgress(cluster(), oldMachines, pools()).replaced).toBe(0);
  });

  it('an old machine of the target version is not counted, a new one is, a deleting one is not', () => {
    const machines = [
      machine('cp-c', '2026-12-25T12:46:00Z'),
      machine('cp-d', '2026-12-25T13:09:37Z'),
      machine('cp-e', '2026-12-25T13:17:04Z'),
      machine('cp-a', '2026-12-25T12:37:34Z', { deleting: true }),
    ];

    expect(replacementProgress(cluster(), machines, pools()).replaced).toBe(2);
  });

  it('a worker is matched to the template of its MachineDeployment', () => {
    const machines = [machine('md-old', '2026-12-25T12:42:12Z', { deployment: 'c1-md-0' }), machine('md-new', '2026-12-25T13:10:00Z', { deployment: 'c1-md-0' })];

    expect(replacementProgress(cluster(), machines, pools()).replaced).toBe(1);
    // a pool whose template still names the old image: nothing of it is new
    expect(replacementProgress(cluster(), machines, pools('c1-cp-new', 'c1-md-old')).replaced).toBe(0);
  });

  it('a new machine of another version than the Cluster names does not count', () => {
    expect(replacementProgress(cluster(NEW_IMAGE, 'v1.38.1+rke2r1'), [machine('cp-d', '2026-12-25T13:09:37Z')], pools()).replaced).toBe(0);
  });

  it('done only when every machine is new and Cluster API reports the topology reconciled', () => {
    const settled = cluster(NEW_IMAGE, VERSION, [{ type: 'TopologyReconciled', status: 'True' }, { type: 'RollingOut', status: 'False' }]);
    const allNew = [machine('cp-d', '2026-12-25T13:09:37Z'), machine('cp-e', '2026-12-25T13:17:04Z'), machine('cp-f', '2026-12-25T13:23:21Z')];

    expect(replacementProgress(settled, allNew, pools())).toMatchObject({
      done: true, replaced: 3, total: 3, message: ''
    });
    // the version count would call this done: every machine runs the version
    expect(replacementProgress(settled, [...allNew.slice(0, 2), oldMachines[2]], pools())).toMatchObject({
      done: false, replaced: 2, total: 3
    });
  });

  it('templates that could not be read: counted by version, and the result says so', () => {
    for (const unknown of [null, {}]) {
      expect(replacementProgress(cluster(), oldMachines, { ...pools(), templates: unknown })).toMatchObject({
        by: 'version', replaced: 3, total: 3
      });
    }
  });
});

describe('the text of the plan states the order Cluster API follows (L49, finding 3)', () => {
  const l10n: any = (yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'l10n', 'en-us.yaml'), 'utf8')) as any).elemental3.replaceUpgrade;
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterDetail.vue'), 'utf8');

  it('control plane first only when the Kubernetes version changes', () => {
    expect(replaceOrder({ version: 'v1.38.1+rke2r1', from: { version: VERSION } })).toBe('controlPlaneFirst');
    expect(replaceOrder({ version: VERSION, from: { version: VERSION } })).toBe('together');
    expect(l10n.plan).toContain('the control plane first');
    expect(l10n.planTogether).not.toContain('control plane first');
    expect(l10n.planTogether).toContain('at the same time');
    expect(l10n.planTogether).toContain('Kubernetes stays at {version}');
  });

  it('the page picks the text by the order, and the progress line by what was counted', () => {
    expect(page).toContain("return replaceOrder(this.replace) === 'controlPlaneFirst' ? 'elemental3.replaceUpgrade.plan' : 'elemental3.replaceUpgrade.planTogether';");
    expect(page).toContain('{{ t(replacePlanKey, {');
    expect(page).toContain("replacing.by === 'machine' ? 'elemental3.replaceUpgrade.progress' : 'elemental3.replaceUpgrade.progressByVersion'");
    expect(page).toContain('return replacementProgress(this.cluster, this.machines, {');
    expect(l10n.progress).toContain('new machines of node image {image}');
    expect(l10n.progressByVersion).toContain('old machines of the same version are counted too');
  });
});
