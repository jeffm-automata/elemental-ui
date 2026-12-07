import {
  CONTROL_PLANE_TEMPLATE_EDIT, NODE_IMAGE_RELEASE_ANNOTATION, nodeImagePlan, nodeImagesOfRelease, templateImagePatch, templateImages
} from '../nodeimage';

const REG = '192.0.2.5:5000/e3p/rke2-manifest';
const image = (name: string, manifest: string, extra: any = {}) => ({
  metadata: {
    name, namespace: extra.namespace || 'agents', creationTimestamp: extra.created || '2026-12-07T05:10:00Z', annotations: manifest ? { [NODE_IMAGE_RELEASE_ANNOTATION]: manifest } : {}
  },
  spec:   { displayName: `${ name }.qcow2` },
  status: { conditions: [{ type: 'Imported', status: extra.importing ? 'False' : 'True' }] },
});
const template = (name: string, ...images: string[]) => ({
  metadata: { name, namespace: 'tenant' },
  spec:     {
    template: {
      spec: {
        cpu:     2,
        memory:  '8Gi',
        volumes: images.map((imageName) => (imageName ? {
          volumeType: 'image', imageName, volumeSize: '40Gi'
        } : { volumeType: 'storageClass', volumeSize: '10Gi' }))
      }
    }
  },
});
const applied = { registry: REG, version: '1.37.2-32.1-e3p.2' };
const IMAGES = [
  image('e3p-start', `${ REG }:1.37.1-17.1`),
  image('e3p-l2-e3-start', `${ REG }:1.37.2-32.1-e3p.2`),
  image('unlabelled', ''),
];
const pools = (worker: any, cp: any) => [
  {
    role: 'controlPlane' as const, pool: 'c1-cp', templateName: cp.metadata.name, template: cp
  },
  {
    role: 'worker' as const, pool: 'c1-md-0', templateName: worker.metadata.name, template: worker
  },
];

describe('nodeImagesOfRelease', () => {
  it('finds the imported images that say they were built from the release, newest first', () => {
    const two = [...IMAGES, image('e3p-newer', `oci://mirror.example/x/rke2-manifest:1.37.2-32.1-e3p.2`, { created: '2026-12-08T00:00:00Z' })];

    expect(nodeImagesOfRelease(two, applied, 'agents').map((i) => i.name)).toStrictEqual(['agents/e3p-newer', 'agents/e3p-l2-e3-start']);
  });

  it('never chooses an image without the annotation, of another release, of another line, still importing, or of another namespace', () => {
    expect(nodeImagesOfRelease([image('a', ''), image('b', `${ REG }:1.37.2-31.2-e3p.2`), image('c', 'reg/x/k3s-manifest:1.37.2-32.1-e3p.2'),
      image('d', `${ REG }:1.37.2-32.1-e3p.2`, { importing: true }), image('e', `${ REG }:1.37.2-32.1-e3p.2`, { namespace: 'other' })], applied, 'agents')).toStrictEqual([]);
    expect(nodeImagesOfRelease(IMAGES, null, 'agents')).toStrictEqual([]);
    expect(nodeImagesOfRelease(null, applied, 'agents')).toStrictEqual([]);
  });
});

describe('templateImagePatch', () => {
  it('replaces the image name of the one image volume and tests the value that was read first', () => {
    expect(templateImagePatch(template('c1-worker', '', 'agents/e3p-start'), 'agents/e3p-l2-e3-start')).toStrictEqual([
      {
        op: 'test', path: '/spec/template/spec/volumes/1/imageName', value: 'agents/e3p-start'
      },
      {
        op: 'replace', path: '/spec/template/spec/volumes/1/imageName', value: 'agents/e3p-l2-e3-start'
      },
    ]);
  });

  it('sends nothing when the template names the image already, has no image volume, or has more than one', () => {
    expect(templateImagePatch(template('t', 'agents/e3p-l2-e3-start'), 'agents/e3p-l2-e3-start')).toBeNull();
    expect(templateImagePatch(template('t', ''), 'agents/x')).toBeNull();
    expect(templateImagePatch(template('t', 'agents/a', 'agents/b'), 'agents/x')).toBeNull();
    expect(templateImagePatch(template('t', 'agents/a'), '')).toBeNull();
    expect(templateImages(null)).toStrictEqual([]);
  });
});

describe('nodeImagePlan', () => {
  const stale = () => pools(template('c1-worker', 'agents/e3p-start'), template('c1-cp', 'agents/e3p-start'));

  it('offers the worker template and leaves the control plane template alone: the switch is off', () => {
    const plan = nodeImagePlan(applied, stale(), IMAGES, 'agents', false);

    expect(CONTROL_PLANE_TEMPLATE_EDIT).toBe(false);
    expect(plan.state).toBe('ready');
    expect(plan.image?.name).toBe('agents/e3p-l2-e3-start');
    expect(plan.edits.map((e) => `${ e.role }:${ e.state }:${ e.patch ? 'patch' : 'none' }`)).toStrictEqual(['controlPlane:off:none', 'worker:stale:patch']);
    expect(plan.edits[1].from).toBe('agents/e3p-start');
  });

  it('with the switch on, the control plane template gets the same kind of patch', () => {
    const plan = nodeImagePlan(applied, stale(), IMAGES, 'agents', false, true);

    expect(plan.edits.map((e) => `${ e.role }:${ e.state }:${ e.patch ? 'patch' : 'none' }`)).toStrictEqual(['controlPlane:stale:patch', 'worker:stale:patch']);
  });

  it('says so, and changes nothing, when this Harvester has no node image of the release', () => {
    const plan = nodeImagePlan(applied, stale(), [IMAGES[0], IMAGES[2]], 'agents', false);

    expect(plan.state).toBe('noImage');
    expect(plan.image).toBeNull();
    expect(plan.edits.every((e) => e.patch === null)).toBe(true);
  });

  it('has nothing to say once the worker template names an image of the release; only the control plane note stays', () => {
    const done = nodeImagePlan(applied, pools(template('c1-worker', 'agents/e3p-l2-e3-start'), template('c1-cp', 'agents/e3p-start')), IMAGES, 'agents', false);

    expect(done.state).toBe('controlPlaneOnly');
    expect(done.edits.map((e) => e.state)).toStrictEqual(['off', 'current']);
    expect(nodeImagePlan(applied, pools(template('c1-worker', 'agents/e3p-l2-e3-start'), template('c1-cp', 'agents/e3p-l2-e3-start')), IMAGES, 'agents', false).state).toBe('none');
  });

  it('offers nothing while an upgrade, a restore or a rollout runs, without an applied release, or without pools', () => {
    expect(nodeImagePlan(applied, stale(), IMAGES, 'agents', true).state).toBe('none');
    expect(nodeImagePlan(null, stale(), IMAGES, 'agents', false).state).toBe('none');
    expect(nodeImagePlan(applied, [], IMAGES, 'agents', false).state).toBe('none');
  });

  it('does not touch a template with two image volumes', () => {
    const plan = nodeImagePlan(applied, pools(template('c1-worker', 'agents/e3p-start', 'agents/data'), template('c1-cp', 'agents/e3p-l2-e3-start')), IMAGES, 'agents', false);

    expect(plan.edits[1]).toMatchObject({ state: 'unsupported', patch: null });
    expect(plan.state).toBe('controlPlaneOnly');
  });
});
