import {
  buildObjects, defaultValues, DEFAULT_UNHEALTHY_MINUTES, IDENTITY_TOKEN_ANNOTATION, RELEASE_ANNOTATION, WizardValues
} from '../objects';
import {
  CLASS_CREATE, CLASS_LABEL, CLASS_VERSION_ANNOTATION, KNOWN_VARIABLES, TEMPLATE_NAMESPACE, autoReplaceTopology, buildClassObjects, classOption,
  classOptions, classRefOf, classVariables, compareKubernetes, fixedField, isClassMade, needsCloudConfig, nodeImageBlocked, poolHealthCheck,
  rebuildVersionGap, relabelTopology,
  releaseStrategy, replacePlan, replaceProgress, replaceRelease, resizeTopology, rotateTopology, scaleTopology, scheduleTopology,
  topologyPoolLabels, topologyPoolName, topologyRotation, withFixedValues
} from '../topology';
import { healthCheckFor } from '../manage';

// The ClusterClass of the project (clusterclass/elemental3-harvester.yaml), as JSON
const CLASS = require('./clusterclass-elemental3-harvester.json');

const copy = (x: any) => JSON.parse(JSON.stringify(x));

function values(over: Partial<WizardValues> = {}): WizardValues {
  return {
    ...defaultValues(),
    name:              'c1',
    namespace:         'tenant',
    vmNamespace:       'agents',
    image:             'agents/e3p-start',
    kubernetesVersion: 'v1.37.2+rke2r1',
    releaseManifest:   'registry.example.com/releases/rke2-manifest:1.37.2-32.1',
    network:           'agents/vm-net',
    sshKeyPair:        'agents/key',
    controlPlane:      {
      count: 3, cpu: 2, memory: 4, disk: 40
    },
    workers: {
      count: 2, cpu: 2, memory: 4, disk: 40
    },
    ...over,
  };
}

/** A template as an administrator would publish it: a copy of the class that pins values */
function template(change: (c: any) => void): any {
  const c = copy(CLASS);

  c.metadata.name = 'small-web';
  change(c);

  return c;
}
const variable = (c: any, name: string) => c.spec.variables.find((v: any) => v.name === name);

describe('the project\'s class, as the form sees it', () => {
  it('is offered, fixes nothing, and every variable it has is one the form knows', () => {
    const o = classOption(CLASS);

    expect(CLASS_CREATE).toBe(true);
    expect(o.key).toBe('e3p-templates/elemental3-harvester');
    expect(o.fixed).toStrictEqual({});
    expect(o.problems).toStrictEqual([]);
    expect(o.workers).toBe(true);
    expect(CLASS.spec.variables.map((v: any) => v.name).sort()).toStrictEqual([...KNOWN_VARIABLES].sort());
  });

  it('lists classes with our label from the template namespace and the cluster\'s own, nothing else', () => {
    const own = template((c) => {
      c.metadata.namespace = 'tenant';
    });
    const elsewhere = template((c) => {
      c.metadata.namespace = 'other-tenant';
    });
    const foreign = template((c) => {
      delete c.metadata.labels[CLASS_LABEL];
    });
    const going = template((c) => {
      c.metadata.name = 'going'; c.metadata.deletionTimestamp = '2026-12-09T00:00:00Z';
    });

    expect(classOptions([CLASS, own, elsewhere, foreign, going], 'tenant').map((o) => o.key)).toStrictEqual(['e3p-templates/elemental3-harvester', 'tenant/small-web']);
    expect(classOptions(null, 'tenant')).toStrictEqual([]);
    expect(TEMPLATE_NAMESPACE).toBe('e3p-templates');
  });
});

describe('a template pins values', () => {
  const pinned = template((c) => {
    // one value allowed: known and shown
    variable(c, 'vmNamespace').schema.openAPIV3Schema.enum = ['agents'];
    variable(c, 'cloudProvider').schema.openAPIV3Schema.enum = ['none'];
    variable(c, 'controlPlaneMachine').schema.openAPIV3Schema.properties.cpu.enum = [4];
    // the variable is gone: the value is in the class's template object
    c.spec.variables = c.spec.variables.filter((v: any) => !['network', 'sshKeyPair', 'registry'].includes(v.name));
  });

  it('by one allowed value or by removing the variable; the form then does not ask', () => {
    const o = classOption(pinned);

    expect(o.problems).toStrictEqual([]);
    expect(o.fixed).toStrictEqual({
      vmNamespace:        { known: true, value: 'agents' },
      cloudProvider:      { known: true, value: 'none' },
      'controlPlane.cpu': { known: true, value: 4 },
      network:            { known: false },
      sshKeyPair:         { known: false },
      registry:           { known: false },
    });
    expect(fixedField(o, 'network')).toBe(true);
    expect(fixedField(o, 'registry.endpoint')).toBe(true);
    expect(fixedField(o, 'image')).toBe(false);
    expect(fixedField(null, 'network')).toBe(false);
  });

  it('known values are put into the form\'s values; fixed variables are not sent', () => {
    const o = classOption(pinned);
    const v = withFixedValues(values({
      vmNamespace: '', cloudProvider: 'harvester', network: '', sshKeyPair: ''
    }), o);

    expect(v.vmNamespace).toBe('agents');
    expect(v.cloudProvider).toBe('none');
    expect(v.controlPlane.cpu).toBe(4);
    expect(classVariables(v, o)).toStrictEqual([
      { name: 'image', value: 'agents/e3p-start' },
      { name: 'controlPlaneMachine', value: { memoryGi: 4, diskGi: 40 } },
      {
        name:  'workerMachine',
        value: {
          cpu: 2, memoryGi: 4, diskGi: 40
        }
      },
    ]);
    // No Secret for an option the template decides
    expect(buildClassObjects({ ...v, registry: { endpoint: 'mirror.example.com' } }, { kubeconfig: 'K' }, o).map((x) => x.key)).toStrictEqual(['cluster', 'identity']);
  });

  it('the project\'s example template (made by clusterclass/make-template.py) leaves image and key pair to the user', () => {
    const small = classOption(require('./clusterclass-template-small.json'));

    expect(small.title).toBe('Small (2 CPU, 4 GiB), namespace agents');
    expect(small.problems).toStrictEqual([]);
    expect(Object.keys(small.fixed).sort()).toStrictEqual([
      'cloudProvider', 'controlPlane.cpu', 'controlPlane.disk', 'controlPlane.memory', 'network', 'vmNamespace', 'workers.cpu', 'workers.disk', 'workers.memory'
    ]);
    expect(small.fixed['workers.memory']).toStrictEqual({ known: true, value: 4 });
    const v = withFixedValues(values({
      vmNamespace:  '',
      network:      '',
      controlPlane: {
        count: 1, cpu: 16, memory: 64, disk: 100
      }
    }), small);

    expect(classVariables(v, small)).toStrictEqual([{ name: 'image', value: 'agents/e3p-start' }, { name: 'sshKeyPair', value: 'agents/key' }]);
    expect([v.vmNamespace, v.network, v.controlPlane.cpu, v.controlPlane.memory, v.controlPlane.disk]).toStrictEqual(['agents', 'agents/vm-vlan-123', 2, 4, 40]);
    expect(buildClassObjects(v, { kubeconfig: 'K' }, small)[0].object.spec.topology.classRef).toStrictEqual({ name: 'elemental3-harvester-small', namespace: 'e3p-templates' });
  });

  it('a template that pins the cloud provider to harvester still gets its credential from the form', () => {
    const cloud = classOption(template((c) => {
      variable(c, 'cloudProvider').schema.openAPIV3Schema.enum = ['harvester'];
    }));
    const v = withFixedValues(values(), cloud);

    expect(needsCloudConfig(v, cloud)).toBe(true);
    const objects = buildClassObjects(v, { kubeconfig: 'K', cloudConfig: 'C' }, cloud);

    expect(objects.map((x) => x.key)).toStrictEqual(['cluster', 'identity', 'cloudConfig']);
    expect(objects[0].object.spec.topology.variables.map((x: any) => x.name)).not.toContain('cloudProvider');
    // removed instead of pinned: the form cannot know
    const gone = classOption(template((c) => {
      c.spec.variables = c.spec.variables.filter((x: any) => x.name !== 'cloudProvider');
    }));

    expect(needsCloudConfig(values({ cloudProvider: 'harvester' }), gone)).toBe(false);
    expect(needsCloudConfig(values({ cloudProvider: 'harvester' }), null)).toBe(true);
    expect(needsCloudConfig(values(), null)).toBe(false);
  });

  it('a template that fixes the image must say which Kubernetes it contains', () => {
    const noVersion = template((c) => {
      variable(c, 'image').schema.openAPIV3Schema.enum = ['agents/e3p-1-37-2'];
    });
    const withVersion = template((c) => {
      variable(c, 'image').schema.openAPIV3Schema.enum = ['agents/e3p-1-37-2'];
      c.metadata.annotations = { [CLASS_VERSION_ANNOTATION]: 'v1.37.2+rke2r1', [RELEASE_ANNOTATION]: 'registry.example.com/releases/rke2-manifest:1.37.2-32.1' };
    });
    const byList = template((c) => {
      c.spec.variables = c.spec.variables.filter((v: any) => v.name !== 'image');
      c.spec.kubernetesVersions = ['v1.37.2+rke2r1'];
    });

    expect(classOption(noVersion).problems).toStrictEqual([{ code: 'imageWithoutVersion' }]);
    expect(classOption(withVersion).problems).toStrictEqual([]);
    expect(classOption(byList).version).toBe('v1.37.2+rke2r1');
    const v = withFixedValues(values({
      image: '', kubernetesVersion: '', releaseManifest: ''
    }), classOption(withVersion));

    expect([v.image, v.kubernetesVersion, v.releaseManifest]).toStrictEqual(['agents/e3p-1-37-2', 'v1.37.2+rke2r1', 'registry.example.com/releases/rke2-manifest:1.37.2-32.1']);
    expect(fixedField(classOption(withVersion), 'kubernetesVersion')).toBe(true);
  });

  it('a class that requires a value the form cannot give is listed last and cannot be used', () => {
    const needsMore = template((c) => {
      c.metadata.name = 'a-first-by-name';
      c.spec.variables.push({
        name: 'costCentre', required: true, schema: { openAPIV3Schema: { type: 'string' } }
      });
      c.spec.variables.push({
        name: 'optionalExtra', required: false, schema: { openAPIV3Schema: { type: 'string', default: '' } }
      });
    });
    const list = classOptions([needsMore, CLASS], 'tenant');

    expect(list.map((o) => o.name)).toStrictEqual(['elemental3-harvester', 'a-first-by-name']);
    expect(list[1].problems).toStrictEqual([{ code: 'unknownVariables', params: { variables: 'costCentre' } }]);
  });
});

describe('create from a class: one Cluster and the Secrets', () => {
  const option = classOption(CLASS);

  it('writes one Cluster API object where the form writes seven, and the same Secret', () => {
    const v = values();
    const objects = buildClassObjects(v, { kubeconfig: 'apiVersion: v1\nusers:\n- user:\n    token: kubeconfig-u-abc:xyz\n' }, option);
    const plain = buildObjects(v, { kubeconfig: 'apiVersion: v1\nusers:\n- user:\n    token: kubeconfig-u-abc:xyz\n' });

    expect(objects.map((o) => o.key)).toStrictEqual(['cluster', 'identity']);
    expect(plain.filter((o) => o.api.kind !== 'Secret')).toHaveLength(8);
    expect(objects[1]).toStrictEqual(plain.find((o) => o.key === 'identity'));

    const c = objects[0].object;

    expect(c.metadata.labels).toStrictEqual(plain[0].object.metadata.labels);
    expect(c.spec.clusterNetwork).toStrictEqual(plain[0].object.spec.clusterNetwork);
    expect(c.spec.controlPlaneRef).toBeUndefined();
    expect(c.spec.topology).toStrictEqual({
      classRef:     { name: 'elemental3-harvester', namespace: 'e3p-templates' },
      version:      'v1.37.2+rke2r1',
      controlPlane: { replicas: 3 },
      workers:      {
        machineDeployments: [{
          class: 'workers', name: 'md-0', replicas: 2
        }]
      },
      variables: [
        { name: 'vmNamespace', value: 'agents' },
        { name: 'image', value: 'agents/e3p-start' },
        { name: 'network', value: 'agents/vm-net' },
        { name: 'sshKeyPair', value: 'agents/key' },
        {
          name:  'controlPlaneMachine',
          value: {
            cpu: 2, memoryGi: 4, diskGi: 40
          }
        },
        {
          name:  'workerMachine',
          value: {
            cpu: 2, memoryGi: 4, diskGi: 40
          }
        },
      ],
    });
    // What the form records about the identity is on the Cluster: the HarvesterCluster is the controller's
    expect(c.metadata.annotations[IDENTITY_TOKEN_ANNOTATION]).toBe('kubeconfig-u-abc');
    expect(c.metadata.annotations[RELEASE_ANNOTATION]).toBe(v.releaseManifest);
    expect(JSON.stringify(c)).not.toContain('xyz');
  });

  it('a class in the cluster\'s own namespace is named without a namespace', () => {
    const own = classOption(template((c) => {
      c.metadata.namespace = 'tenant';
    }));

    expect(buildClassObjects(values(), { kubeconfig: 'K' }, own)[0].object.spec.topology.classRef).toStrictEqual({ name: 'small-web' });
  });

  it('writes every option of the form as a variable or a Secret', () => {
    const v = values({
      endpointMode:     'address',
      controlPlaneHost: '192.168.123.50',
      cloudProvider:    'harvester',
      autoReplace:      false,
      registry:         {
        endpoint: 'mirror.example.com:5000', username: 'u', password: 'not-a-real-password'
      },
    });
    const objects = buildClassObjects(v, { kubeconfig: 'K', cloudConfig: 'C' }, option);
    const t = objects[0].object.spec.topology;

    expect(objects.map((o) => o.key)).toStrictEqual(['cluster', 'identity', 'cloudConfig', 'registries']);
    expect(t.variables.slice(6)).toStrictEqual([
      { name: 'controlPlaneEndpoint', value: { mode: 'address', host: '192.168.123.50' } },
      { name: 'cloudProvider', value: 'harvester' },
      { name: 'registry', value: { fromSecret: true } },
    ]);
    expect(t.workers.machineDeployments[0].healthCheck).toStrictEqual({ enabled: false });
    // The credentials are in the Secret, never in the Cluster
    expect(JSON.stringify(objects[0].object)).not.toContain('not-a-real-password');
    expect(objects[3].object.stringData['registries.yaml']).toContain('not-a-real-password');
  });

  it('other minutes for automatic replacement replace the class\'s checks; the default writes nothing', () => {
    expect(poolHealthCheck(true)).toBeNull();
    expect(poolHealthCheck(true, DEFAULT_UNHEALTHY_MINUTES)).toBeNull();
    expect(poolHealthCheck(true, 10)).toStrictEqual({
      enabled: true,
      checks:  {
        nodeStartupTimeoutSeconds: 1800,
        unhealthyNodeConditions:   [{
          type: 'Ready', status: 'False', timeoutSeconds: 600
        }, {
          type: 'Ready', status: 'Unknown', timeoutSeconds: 600
        }]
      },
    });
  });

  it('a pool of 0 workers is written, so that the cluster page can scale it', () => {
    const t = buildClassObjects(values({
      workers: {
        count: 0, cpu: 2, memory: 4, disk: 40
      }
    }), { kubeconfig: 'K' }, option)[0].object.spec.topology;

    expect(t.workers.machineDeployments[0].replicas).toBe(0);
  });
});

describe('later changes are one guarded write to the Cluster', () => {
  const cluster = () => {
    const c = buildClassObjects(values(), { kubeconfig: 'K' }, classOption(CLASS))[0].object;

    c.metadata.resourceVersion = '4711';

    return c;
  };
  const changed = (patch: any[]) => {
    expect(patch).toHaveLength(2);
    expect(patch[0]).toStrictEqual({
      op: 'test', path: '/metadata/resourceVersion', value: '4711'
    });
    expect(patch[1].op).toBe('replace');
    expect(patch[1].path).toBe('/spec/topology');

    return patch[1].value;
  };

  it('knows a class-made cluster, and its pools by the controller\'s label or by name', () => {
    expect(isClassMade(cluster())).toBe(true);
    expect(classRefOf(cluster())).toStrictEqual({ name: 'elemental3-harvester', namespace: 'e3p-templates' });
    expect(isClassMade(buildObjects(values(), { kubeconfig: 'K' })[0].object)).toBe(false);
    expect(classRefOf(null)).toBeNull();
    expect(topologyPoolName({ metadata: { name: 'c1-md-0', labels: { 'topology.cluster.x-k8s.io/deployment-name': 'md-0' } } }, 'c1')).toBe('md-0');
    expect(topologyPoolName({ metadata: { name: 'c1-md-0' } }, 'c1')).toBe('md-0');
  });

  it('scale: the pool\'s or the control plane\'s replicas, nothing else changes', () => {
    const before = cluster();
    const workers = changed(scaleTopology(before, 'md-0', 5));

    expect(workers.workers.machineDeployments[0].replicas).toBe(5);
    expect({ ...workers, workers: before.spec.topology.workers }).toStrictEqual(before.spec.topology);
    expect(changed(scaleTopology(before, '', 1)).controlPlane).toStrictEqual({ replicas: 1 });
    expect(before.spec.topology.workers.machineDeployments[0].replicas).toBe(2);
    expect(() => scaleTopology(before, 'md-9', 1)).toThrow('no worker pool "md-9"');
  });

  it('resize, labels: the pool\'s own values of the variables, beside each other', () => {
    const c = cluster();

    c.spec.topology = changed(resizeTopology(c, 'md-0', { cpu: 8, memory: 16 }, 40));
    c.spec.topology = changed(relabelTopology(c, 'md-0', ['tier=web']));
    expect(c.spec.topology.workers.machineDeployments[0].variables).toStrictEqual({
      overrides: [{
        name:  'workerMachine',
        value: {
          cpu: 8, memoryGi: 16, diskGi: 40
        }
      }, { name: 'workerLabels', value: ['tier=web'] }]
    });
    expect(topologyPoolLabels(c, 'md-0')).toStrictEqual(['tier=web']);
    expect(topologyPoolLabels(cluster(), 'md-0')).toStrictEqual([]);
    c.spec.topology = changed(resizeTopology(c, 'md-0', { cpu: 2, memory: 4 }, 40));
    expect(c.spec.topology.workers.machineDeployments[0].variables.overrides.map((o: any) => o.name)).toStrictEqual(['workerLabels', 'workerMachine']);
  });

  it('automatic replacement off, on with other minutes, and back to the class\'s own', () => {
    const c = cluster();

    c.spec.topology = changed(autoReplaceTopology(c, 'md-0', false));
    expect(c.spec.topology.workers.machineDeployments[0].healthCheck).toStrictEqual({ enabled: false });
    c.spec.topology = changed(autoReplaceTopology(c, 'md-0', true, 10));
    expect(c.spec.topology.workers.machineDeployments[0].healthCheck.checks.unhealthyNodeConditions[0].timeoutSeconds).toBe(600);
    c.spec.topology = changed(autoReplaceTopology(c, 'md-0', true));
    expect(c.spec.topology.workers.machineDeployments[0].healthCheck).toBeUndefined();
  });

  it('certificate rotation: the variable for the control plane, rollout.after for each pool', () => {
    const c = cluster();
    const all = changed(rotateTopology(c, 'all', '2026-12-09T15:00:00Z'));

    expect(all.variables[all.variables.length - 1]).toStrictEqual({ name: 'certificateRotation', value: '2026-12-09T15:00:00Z' });
    expect(all.workers.machineDeployments[0].rollout).toStrictEqual({ after: '2026-12-09T15:00:00Z' });
    expect(topologyRotation({ spec: { topology: all } })).toBe('2026-12-09T15:00:00Z');
    expect(topologyRotation(c)).toBe('');
    const workers = changed(rotateTopology(c, 'workers', '2026-12-09T15:00:00Z'));

    expect(workers.variables).toStrictEqual(c.spec.topology.variables);
    expect(changed(rotateTopology(c, 'controlPlane', '2026-12-09T15:00:00Z')).workers).toStrictEqual(c.spec.topology.workers);
  });

  it('snapshots: schedule alone, with an S3 target, CA changed later, target removed', () => {
    const c = cluster();
    const last = (t: any) => t.variables[t.variables.length - 1];

    c.spec.topology = changed(scheduleTopology(c, ' 0  */6 * * * ', 8));
    expect(last(c.spec.topology)).toStrictEqual({ name: 'etcdSnapshots', value: { scheduleCron: '0 */6 * * *', retention: 8 } });
    c.spec.topology = changed(scheduleTopology(c, '0 */6 * * *', 8, {
      endpoint: 's3.example.com:9000', bucket: 'snaps', folder: 'c1', region: '', skipTlsVerify: false, secretName: 'c1-etcd-s3-abc'
    } as any));
    expect(last(c.spec.topology).value.s3).toStrictEqual({
      endpoint: 's3.example.com:9000', bucket: 'snaps', folder: 'c1', region: '', skipTlsVerify: false, credentialSecret: 'c1-etcd-s3-abc', caSecret: ''
    });
    // undefined leaves the target; a CA Secret is added to it
    c.spec.topology = changed(scheduleTopology(c, '0 3 * * *', 5, undefined, { name: 'c1-etcd-s3-ca-def' }));
    expect(last(c.spec.topology).value).toMatchObject({ scheduleCron: '0 3 * * *', s3: { bucket: 'snaps', caSecret: 'c1-etcd-s3-ca-def' } });
    c.spec.topology = changed(scheduleTopology(c, '0 3 * * *', 5, undefined, null));
    expect(last(c.spec.topology).value.s3.caSecret).toBe('');
    c.spec.topology = changed(scheduleTopology(c, '0 3 * * *', 5, null));
    expect(last(c.spec.topology).value).toStrictEqual({ scheduleCron: '0 3 * * *', retention: 5 });
    expect(c.spec.topology.variables.filter((x: any) => x.name === 'etcdSnapshots')).toHaveLength(1);
  });

  it('the page finds the health check the controller made for a pool, and the form\'s own', () => {
    const controllers = {
      metadata: { name: 'c1-md-0', labels: { 'topology.cluster.x-k8s.io/owned': '' } },
      spec:     { clusterName: 'c1', selector: { matchLabels: { 'topology.cluster.x-k8s.io/deployment-name': 'md-0', 'topology.cluster.x-k8s.io/owned': '' } } },
    };
    const forms = { metadata: { name: 'c1-md-0-auto-replace' }, spec: { clusterName: 'c1', selector: { matchLabels: { 'cluster.x-k8s.io/deployment-name': 'c1-md-0' } } } };
    const other = { metadata: { name: 'c1-md-0' }, spec: { clusterName: 'c2', selector: { matchLabels: {} } } };

    expect(healthCheckFor([other, controllers], 'c1', 'c1-md-0')).toBe(controllers);
    expect(healthCheckFor([other, forms], 'c1', 'c1-md-0')).toBe(forms);
    expect(healthCheckFor([other], 'c1', 'c1-md-0')).toBeUndefined();
    // a check somebody named like the pool, without the controller's label, is not taken for the controller's
    expect(healthCheckFor([{ metadata: { name: 'c1-md-0' }, spec: { clusterName: 'c1', selector: { matchLabels: { app: 'x' } } } }], 'c1', 'c1-md-0')).toBeUndefined();
  });

  it('the template edit for new machines is not offered on a class-made cluster', () => {
    expect(nodeImageBlocked(cluster())).toBe(true);
    expect(nodeImageBlocked(buildObjects(values(), { kubeconfig: 'K' })[0].object)).toBe(false);
  });
});

describe('upgrade by replacing every machine', () => {
  const image = (name: string, manifest: string) => ({
    metadata: {
      name, namespace: 'agents', annotations: { 'elemental.suse.com/release-manifest': manifest }, creationTimestamp: '2026-12-01T00:00:00Z'
    },
    spec:   { displayName: name },
    status: { conditions: [{ type: 'Imported', status: 'True' }] },
  });
  const images = [image('e3p-start', 'registry.example.com/releases/rke2-manifest:1.37.2-32.1'), image('e3p-next', 'registry.example.com/releases/rke2-manifest:1.38.1-33.1')];
  const target = {
    registry: 'registry.example.com/releases/rke2-manifest', version: '1.38.1-33.1', kubernetes: 'v1.38.1+rke2r1'
  };
  const cluster = () => {
    const c = buildClassObjects(values(), { kubeconfig: 'K' }, classOption(CLASS))[0].object;

    c.metadata.resourceVersion = '7';

    return c;
  };
  const facts = (over: any = {}) => ({
    cluster: cluster(), target, images, kubelets: ['v1.37.2+rke2r1', 'v1.37.2+rke2r1'], upgradeRunning: false, rolloutRunning: false, ...over
  });
  const codes = (f: any) => replacePlan(f).blocks.map((b) => b.code);

  it('is one change of the Cluster: version and image together, from the release', () => {
    const plan = replacePlan(facts());

    expect(plan.blocks).toStrictEqual([]);
    expect(plan.from).toStrictEqual({ image: 'agents/e3p-start', version: 'v1.37.2+rke2r1' });
    expect(plan.image?.name).toBe('agents/e3p-next');
    expect(plan.patch?.[0]).toStrictEqual({
      op: 'test', path: '/metadata/resourceVersion', value: '7'
    });
    const t = plan.patch?.[1].value;

    expect(t.version).toBe('v1.38.1+rke2r1');
    expect(t.variables.find((x: any) => x.name === 'image').value).toBe('agents/e3p-next');
    expect(t.variables.filter((x: any) => x.name !== 'image')).toStrictEqual(cluster().spec.topology.variables.filter((x: any) => x.name !== 'image'));
    expect(t.workers).toStrictEqual(cluster().spec.topology.workers);
    // and the release the machines are made from is recorded with it
    expect(plan.patch?.[2]).toStrictEqual({
      op: 'add', path: '/metadata/annotations/elemental.suse.com~1release-manifest', value: 'registry.example.com/releases/rke2-manifest:1.38.1-33.1'
    });
    const bare = cluster();

    delete bare.metadata.annotations;
    expect(replacePlan(facts({ cluster: bare })).patch?.[2]).toStrictEqual({
      op: 'add', path: '/metadata/annotations', value: { 'elemental.suse.com/release-manifest': 'registry.example.com/releases/rke2-manifest:1.38.1-33.1' }
    });
  });

  it('is refused, with the reason, and then has no patch', () => {
    expect(codes(facts({ upgradeRunning: true }))).toStrictEqual(['upgradeRunning']);
    expect(codes(facts({ rolloutRunning: true }))).toStrictEqual(['rolloutRunning']);
    expect(codes(facts({ images: [images[0]] }))).toStrictEqual(['noImage']);
    expect(codes(facts({ images: null }))).toStrictEqual(['imagesUnknown']);
    expect(codes(facts({ target: { ...target, kubernetes: '' } }))).toStrictEqual(['noVersion']);
    expect(codes(facts({ target: null }))).toStrictEqual(['noTarget']);
    expect(codes(facts({ kubelets: null }))).toStrictEqual(['nodesUnknown']);
    expect(codes(facts({ cluster: buildObjects(values(), { kubeconfig: 'K' })[0].object }))).toContain('notClassMade');
    expect(replacePlan(facts({ upgradeRunning: true })).patch).toBeNull();
  });

  it('is refused below what the nodes run: after upgrades in place the Cluster names an older version than they do', () => {
    // Created at 1.37, upgraded in place to 1.39: "1.38" would be one minor up for Cluster API and a downgrade of every node
    const f = facts({ kubelets: ['v1.39.0+rke2r1', 'v1.39.0+rke2r1'] });

    expect(replacePlan(f).blocks).toStrictEqual([{ code: 'belowNodes', params: { version: 'v1.38.1+rke2r1', running: 'v1.39.0+rke2r1' } }]);
    // and the release they do run is two minors from the recorded one: Cluster API refuses that step
    const same = facts({
      kubelets: ['v1.39.0+rke2r1'],
      target:   {
        registry: target.registry, version: '1.39.0-34.1', kubernetes: 'v1.39.0+rke2r1'
      },
      images: [...images, image('e3p-139', 'registry.example.com/releases/rke2-manifest:1.39.0-34.1')],
    });

    expect(replacePlan(same).blocks).toStrictEqual([{ code: 'minorSkipped', params: { version: 'v1.39.0+rke2r1', recorded: 'v1.37.2+rke2r1' } }]);
  });

  it('is refused for a version below the recorded one, and when there is nothing to change', () => {
    const older = {
      registry: target.registry, version: '1.36.4-30.1', kubernetes: 'v1.36.4+rke2r1'
    };

    expect(codes(facts({
      target: older, images: [...images, image('e3p-old', 'registry.example.com/releases/rke2-manifest:1.36.4-30.1')], kubelets: ['v1.36.4+rke2r1']
    }))).toStrictEqual(['belowRecorded']);
    const same = {
      registry: target.registry, version: '1.37.2-32.1', kubernetes: 'v1.37.2+rke2r1'
    };

    expect(codes(facts({ target: same }))).toStrictEqual(['nothingToDo']);
  });

  it('a template that fixes the image cannot be upgraded this way', () => {
    const c = cluster();

    c.spec.topology.variables = c.spec.topology.variables.filter((x: any) => x.name !== 'image');
    expect(codes(facts({ cluster: c }))).toContain('imageFixed');
  });

  it('compares Kubernetes versions as RKE2 writes them', () => {
    expect(compareKubernetes('v1.38.1+rke2r1', 'v1.37.9+rke2r3')).toBeGreaterThan(0);
    expect(compareKubernetes('v1.37.2+rke2r2', 'v1.37.2+rke2r1')).toBeGreaterThan(0);
    expect(compareKubernetes('v1.37.2+rke2r1', 'v1.37.2+rke2r1')).toBe(0);
    expect(compareKubernetes('v1.9.0', 'v1.10.0')).toBeLessThan(0);
    expect(compareKubernetes('nonsense', 'v1.10.0')).toBe(0);
  });

  it('the Release names the strategy, and progress is read from the Cluster and its machines', () => {
    const release = { metadata: { name: 'c1-release' }, spec: { version: '1.38.1-33.1', registry: target.registry } };

    expect(replaceRelease(release).spec).toStrictEqual({
      version: '1.38.1-33.1', registry: target.registry, upgradeStrategy: 'Replace'
    });
    expect(release.spec).not.toHaveProperty('upgradeStrategy');
    expect(releaseStrategy(replaceRelease(release))).toBe('Replace');
    expect(releaseStrategy(release)).toBe('InPlace');
    expect(releaseStrategy(null)).toBe('InPlace');

    const c = cluster();

    c.spec.topology.version = 'v1.38.1+rke2r1';
    const m = (version: string, deleting = false) => ({ metadata: deleting ? { deletionTimestamp: 'x' } : {}, spec: { version } });

    c.status = {
      conditions: [{
        type: 'TopologyReconciled', status: 'False', message: 'Control plane is upgrading to v1.38.1+rke2r1'
      }, { type: 'RollingOut', status: 'True' }]
    };
    expect(replaceProgress(c, [m('v1.38.1+rke2r1'), m('v1.37.2+rke2r1'), m('v1.37.2+rke2r1', true)])).toStrictEqual({
      done: false, replaced: 1, total: 3, message: 'Control plane is upgrading to v1.38.1+rke2r1'
    });
    c.status = { conditions: [{ type: 'TopologyReconciled', status: 'True' }, { type: 'RollingOut', status: 'False' }] };
    expect(replaceProgress(c, [m('v1.38.1+rke2r1'), m('v1.38.1+rke2r1')])).toStrictEqual({
      done: true, replaced: 2, total: 2, message: ''
    });
    expect(replaceProgress(c, []).done).toBe(false);
  });
});


// ---- 0.7.17: the unsafe rebuild of a class-made cluster (design/clusterclass.md section 4a) ----

describe('rebuildVersionGap: a class-made cluster that was upgraded in place across a minor version', () => {
  const made = (version: string, classRef: any = { name: 'elemental3-harvester', namespace: 'e3p-templates' }) => ({
    metadata: { name: 'c1', namespace: 'tenant' },
    spec:     { topology: { classRef, version } },
  });

  it('warns when a node runs a newer minor version than the one new machines are made with', () => {
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), ['v1.37.2+rke2r1', 'v1.37.2+rke2r1'])).toStrictEqual({ made: 'v1.36.4+rke2r1', runs: 'v1.37.2+rke2r1' });
  });

  it('takes the newest of everything it is given, and reads a release as the Kubernetes version it is named after', () => {
    // mid-upgrade: one node ahead; the Machines and the copied snapshot list say less
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), ['v1.36.4+rke2r1', 'v1.37.2+rke2r1', 'v1.36.4+rke2r1'])?.runs).toBe('v1.37.2+rke2r1');
    // the cluster is lost: no node can be read; the Machines still record their kubelets
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), [undefined, null, '', 'v1.37.1+rke2r2'])?.runs).toBe('v1.37.1+rke2r2');
    // only the release of the copied snapshot list is known
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), ['1.37.2-32.1-e3p.7'])).toStrictEqual({ made: 'v1.36.4+rke2r1', runs: '1.37.2-32.1-e3p.7' });
    expect(rebuildVersionGap(made('v1.37.2+rke2r1'), ['1.37.2-32.1-e3p.7', '1.37.2-31.2-e3p.7'])).toBeNull();
  });

  it('does not warn within one minor version: a patch apart is the case the page already describes', () => {
    expect(rebuildVersionGap(made('v1.37.1+rke2r1'), ['v1.37.2+rke2r1'])).toBeNull();
    expect(rebuildVersionGap(made('v1.37.2+rke2r1'), ['v1.37.2+rke2r2'])).toBeNull();
    expect(rebuildVersionGap(made('v1.37.2+rke2r1'), ['v1.37.2+rke2r1'])).toBeNull();
  });

  it('does not warn after an upgrade by replacement, which moves the version the Cluster names', () => {
    expect(rebuildVersionGap(made('v1.37.2+rke2r1'), ['v1.37.2+rke2r1', 'v1.36.4+rke2r1'])).toBeNull();
    // a replacement that is under way: the Cluster names the target, the nodes are still behind
    expect(rebuildVersionGap(made('v1.38.0+rke2r1'), ['v1.37.2+rke2r1'])).toBeNull();
  });

  it('does not warn on a cluster whose objects were written one by one: its control plane template can be changed', () => {
    expect(rebuildVersionGap({ metadata: { name: 'c1' }, spec: {} }, ['v1.37.2+rke2r1'])).toBeNull();
    expect(rebuildVersionGap(made('v1.36.4+rke2r1', null), ['v1.37.2+rke2r1'])).toBeNull();
    expect(rebuildVersionGap(null, ['v1.37.2+rke2r1'])).toBeNull();
  });

  it('says nothing when it cannot read a version, on either side', () => {
    expect(rebuildVersionGap(made(''), ['v1.37.2+rke2r1'])).toBeNull();
    expect(rebuildVersionGap(made('latest'), ['v1.37.2+rke2r1'])).toBeNull();
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), [])).toBeNull();
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), null)).toBeNull();
    expect(rebuildVersionGap(made('v1.36.4+rke2r1'), ['unknown', undefined])).toBeNull();
  });

  it('counts a major version as well', () => {
    expect(rebuildVersionGap(made('v1.40.0+rke2r1'), ['v2.0.0+rke2r1'])?.runs).toBe('v2.0.0+rke2r1');
    expect(rebuildVersionGap(made('v2.0.0+rke2r1'), ['v1.40.3+rke2r1'])).toBeNull();
  });
});
