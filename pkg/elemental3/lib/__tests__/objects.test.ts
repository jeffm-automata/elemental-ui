import {
  API, IMPORT_LABEL, READ_API, accessReview, buildObjects, collectionPath, defaultValues, isIPv4, names, objectPath, rightText, validate, WizardValues,
  poolTemplatePatch, resizedMachineTemplate, templateSize, validSize,
  CLOUD_CONFIG_PATH, CLOUD_SECRET_NAME, ELEMENTAL_REGISTRIES_PATH, IDENTITY_EXPIRES_ANNOTATION, IDENTITY_KUBECONFIG_ANNOTATION, IDENTITY_TOKEN_ANNOTATION,
  RKE2_REGISTRIES_PATH, cloudConfigRequest, cloudConfigText, identityRecord,
  cloudSecretManifest, cloudServiceAccountPath, identityTokenName, keptRegistries, registriesYaml, registryEndpoint
} from '../objects';

function values(over: Partial<WizardValues> = {}): WizardValues {
  return {
    ...defaultValues(),
    name:              'demo',
    vmNamespace:       'tenant',
    image:             'tenant/elemental-1372',
    kubernetesVersion: 'v1.37.2+rke2r1',
    network:           'tenant/vm-vlan',
    sshKeyPair:        'tenant/key',
    controlPlaneHost:  '192.0.2.10',
    controlPlane:      {
      count: 1, cpu: 4, memory: 8, disk: 40
    },
    workers: {
      count: 1, cpu: 4, memory: 8, disk: 40
    },
    ...over,
  };
}

describe('defaultValues', () => {
  it('matches the defaults of the provisioning v2 Harvester form: one machine, 2 CPUs, 4 GiB, 40 GiB', () => {
    const d = defaultValues();

    expect(d.controlPlane).toStrictEqual({
      count: 1, cpu: 2, memory: 4, disk: 40
    });
    expect(d.workers).toStrictEqual({
      count: 0, cpu: 2, memory: 4, disk: 40
    });
    expect(d.namespace).toBe('fleet-default');
  });
});

describe('validate', () => {
  it('accepts a complete form', () => {
    expect(validate(values())).toStrictEqual([]);
  });

  it('lists every missing required field of an empty form', () => {
    const fields = validate(defaultValues()).filter((e) => e.code === 'required').map((e) => e.field);

    expect(fields).toStrictEqual(['name', 'vmNamespace', 'image', 'kubernetesVersion', 'network', 'sshKeyPair']);
    expect(validate({ ...defaultValues(), endpointMode: 'address' }).filter((e) => e.code === 'required').map((e) => e.field)).toContain('controlPlaneHost');
  });

  it.each([
    ['name', 'Demo'],
    ['name', '1demo'],
    ['name', 'demo-'],
    ['name', 'a'.repeat(41)],
    ['kubernetesVersion', '1.37.2'],
    ['kubernetesVersion', 'v1.37.2'],
    ['controlPlaneHost', '192.0.2'],
    ['controlPlaneHost', '192.0.2.256'],
    ['controlPlaneHost', 'example.com'],
    ['image', 'no-namespace'],
    ['network', 'no-namespace'],
    ['sshKeyPair', 'no-namespace'],
  ])('rejects %s = %s', (field, value) => {
    // The address is only read with the advanced fixed-address option
    const errors = validate(values({ endpointMode: 'address', [field]: value } as any));

    expect(errors.map((e) => e.field)).toStrictEqual([field]);
  });

  it('needs at least one control plane machine and allows zero workers', () => {
    const v = values();

    v.controlPlane.count = 0;
    v.workers.count = 0;
    expect(validate(v).map((e) => e.field)).toStrictEqual(['controlPlane.count']);
    v.controlPlane.count = 1;
    v.workers.count = -1;
    expect(validate(v).map((e) => e.field)).toStrictEqual(['workers.count']);
  });

  it('rejects sizes that are not whole numbers of at least 1', () => {
    const v = values();

    v.workers.memory = 0;
    v.controlPlane.cpu = 1.5;
    expect(validate(v).map((e) => e.field)).toStrictEqual(['controlPlane.cpu', 'workers.memory']);
  });
});

describe('isIPv4', () => {
  it.each(['192.0.2.1', '10.0.0.255'])('accepts %s', (a) => expect(isIPv4(a)).toBe(true));
  it.each(['', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1.2.3.999', 'a.b.c.d'])('rejects %s', (a) => expect(isIPv4(a)).toBe(false));
});

describe('buildObjects', () => {
  const v = values({
    workers: {
      count: 2, cpu: 2, memory: 6, disk: 50
    }
  });
  const objects = buildObjects(v, { kubeconfig: 'KUBECONFIG', clusterUid: 'uid-1' });
  const byKey = (key: string) => objects.find((o) => o.key === key)?.object;
  const n = names('demo');

  it('writes the eight objects of the proven set and the health check of the worker pool, the Cluster first', () => {
    expect(objects.map((o) => `${ o.object.kind }/${ o.object.metadata.name }`)).toStrictEqual([
      'Cluster/demo',
      'Secret/demo-harvester-identity',
      'HarvesterCluster/demo',
      'RKE2ControlPlane/demo-cp',
      'HarvesterMachineTemplate/demo-cp',
      'RKE2ConfigTemplate/demo-worker',
      'HarvesterMachineTemplate/demo-worker',
      'MachineDeployment/demo-md-0',
      'MachineHealthCheck/demo-md-0-auto-replace',
    ]);
    objects.forEach((o) => {
      expect(o.object.metadata.namespace).toBe('fleet-default');
      expect(o.object.kind).toBe(o.api.kind);
      expect(o.object.apiVersion).toBe(o.api.group ? `${ o.api.group }/${ o.api.version }` : o.api.version);
    });
  });

  it('labels the Cluster for the Rancher Turtles import and wires the references', () => {
    const cluster = byKey('cluster');

    expect(cluster.metadata.labels[IMPORT_LABEL]).toBe('true');
    expect(cluster.spec.controlPlaneRef).toStrictEqual({
      apiGroup: 'controlplane.cluster.x-k8s.io', kind: 'RKE2ControlPlane', name: n.controlPlane
    });
    expect(cluster.spec.infrastructureRef).toStrictEqual({
      apiGroup: 'infrastructure.cluster.x-k8s.io', kind: 'HarvesterCluster', name: n.infraCluster
    });
    expect(cluster.spec.clusterNetwork.pods.cidrBlocks).toStrictEqual(['10.42.0.0/16']);
    expect(cluster.spec.clusterNetwork.services.cidrBlocks).toStrictEqual(['10.43.0.0/16']);
  });

  it('puts the kubeconfig into an identity Secret owned by the Cluster', () => {
    const secret = byKey('identity');

    expect(secret.stringData).toStrictEqual({ kubeconfig: 'KUBECONFIG' });
    expect(secret.metadata.ownerReferences).toStrictEqual([{
      apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Cluster', name: 'demo', uid: 'uid-1'
    }]);
    expect(byKey('infraCluster').spec.identitySecret).toStrictEqual({ name: n.identity, namespace: 'fleet-default' });
  });

  it('leaves the owner out when the Cluster UID is not known', () => {
    const secret = buildObjects(v, { kubeconfig: 'K' }).find((o) => o.key === 'identity')?.object;

    expect(secret.metadata.ownerReferences).toBeUndefined();
  });

  it('describes the Harvester side: namespace, identity, and a load balancer with the RKE2 registration port; no endpoint', () => {
    expect(byKey('infraCluster').spec).toStrictEqual({
      targetNamespace:    'tenant',
      identitySecret:     { name: n.identity, namespace: 'fleet-default' },
      loadBalancerConfig: {
        ipamType:  'dhcp',
        listeners: [{
          name: 'rke2-server', port: 9345, protocol: 'TCP', backendPort: 9345
        }],
      },
    });
    expect(byKey('infraCluster').metadata.annotations).toBeUndefined();
  });

  it('writes no address, no kube-vip, no files and no commands by default: the provider does all of it', () => {
    const text = JSON.stringify(objects);

    expect(defaultValues().endpointMode).toBe('loadBalancer');
    expect(text).not.toContain('192.0.2.10');
    expect(text).not.toContain('kube-vip');
    expect(text).not.toContain('node-address');
    expect(text).not.toContain('managed-by');
    expect(byKey('controlPlane').spec.files).toBeUndefined();
    expect(byKey('controlPlane').spec.postRKE2Commands).toBeUndefined();
    expect(byKey('workerBootstrap').spec.template.spec).toStrictEqual({ gzipUserData: false, agentConfig: { airGapped: true } });
    expect(validate(values({ controlPlaneHost: '' }))).toStrictEqual([]);
  });

  it('uses one release for every machine: same image and same version in all pools', () => {
    const cp = byKey('controlPlane');
    const md = byKey('workers');

    expect(cp.spec.version).toBe('v1.37.2+rke2r1');
    expect(md.spec.template.spec.version).toBe('v1.37.2+rke2r1');
    expect(byKey('controlPlaneMachines').spec.template.spec.volumes[0].imageName).toBe('tenant/elemental-1372');
    expect(byKey('workerMachines').spec.template.spec.volumes[0].imageName).toBe('tenant/elemental-1372');
  });

  it('sizes each pool from its own fields', () => {
    expect(byKey('controlPlane').spec.replicas).toBe(1);
    expect(byKey('workers').spec.replicas).toBe(2);
    expect(byKey('controlPlaneMachines').spec.template.spec).toMatchObject({
      cpu: 4, memory: '8Gi', networks: ['tenant/vm-vlan'], sshUser: 'root', sshKeyPair: 'tenant/key', firmware: { efi: true }
    });
    expect(byKey('workerMachines').spec.template.spec).toMatchObject({ cpu: 2, memory: '6Gi' });
    expect(byKey('workerMachines').spec.template.spec.volumes).toStrictEqual([{
      volumeType: 'image', imageName: 'tenant/elemental-1372', volumeSize: '50Gi', bootOrder: 1
    }]);
  });

  it('configures CAPRKE2 for an image that already contains RKE2', () => {
    const cp = byKey('controlPlane').spec;
    const worker = byKey('workerBootstrap').spec.template.spec;

    expect(cp.agentConfig).toStrictEqual({ airGapped: true });
    expect(worker.agentConfig).toStrictEqual({ airGapped: true });
    expect(cp.gzipUserData).toBe(false);
    expect(worker.gzipUserData).toBe(false);
    expect(cp.registrationMethod).toBe('control-plane-endpoint');
    expect(cp.serverConfig).toStrictEqual({ cloudProviderName: 'external', disableComponents: { kubernetesComponents: ['cloudController'] } });
    expect(cp.machineTemplate.spec.infrastructureRef).toStrictEqual({
      apiGroup: 'infrastructure.cluster.x-k8s.io', kind: 'HarvesterMachineTemplate', name: n.controlPlane
    });
  });

  describe('with a fixed control plane address (advanced)', () => {
    const fixed = buildObjects(values({ endpointMode: 'address' }), { kubeconfig: 'KUBECONFIG', clusterUid: 'uid-1' });
    const fx = (key: string) => fixed.find((o) => o.key === key)!.object;

    it('needs an IPv4 address', () => {
      expect(validate(values({ endpointMode: 'address' }))).toStrictEqual([]);
      expect(validate(values({ endpointMode: 'address', controlPlaneHost: '' })).map((e) => e.field)).toStrictEqual(['controlPlaneHost']);
      expect(validate(values({ endpointMode: 'address', controlPlaneHost: 'cp.example' })).map((e) => e.code)).toStrictEqual(['controlPlaneHost']);
    });

    it('tells the provider to create no load balancer and to keep the endpoint: external, never dhcp', () => {
      expect(fx('infraCluster').spec).toStrictEqual({
        targetNamespace:      'tenant',
        identitySecret:       { name: n.identity, namespace: 'fleet-default' },
        loadBalancerConfig:   { ipamType: 'external' },
        controlPlaneEndpoint: { host: '192.0.2.10', port: 6443 },
      });
    });

    it('writes the typed address in exactly two places, both from the one field: endpoint and kube-vip', () => {
      expect(JSON.stringify(fixed).split('192.0.2.10').length - 1).toBe(2);
    });

    it('announces the address with kube-vip on control plane machines only, and carries no other file', () => {
      const cpFiles = fx('controlPlane').spec.files;

      expect(cpFiles.map((f: any) => f.path)).toStrictEqual(['/var/lib/rancher/rke2/server/manifests/elemental-kube-vip.yaml']);
      expect(cpFiles[0].content).toContain('{name: address, value: "192.0.2.10"}');
      expect(cpFiles[0].content).toContain('{name: port, value: "6443"}');
      expect(fx('controlPlane').spec.postRKE2Commands).toBeUndefined();
      expect(fx('workerBootstrap').spec.template.spec).toStrictEqual({ gzipUserData: false, agentConfig: { airGapped: true } });
    });

    it('writes the same eight objects otherwise', () => {
      expect(fixed.map((o) => o.key)).toStrictEqual(objects.map((o) => o.key));
      expect(fx('workers').spec.template.spec.version).toBe(byKey('workers').spec.template.spec.version);
    });
  });

  it('names the logged-in user as creator of the Cluster, the way Rancher does for its own clusters', () => {
    const o = buildObjects(values({ creatorId: 'u-abcde' }), { kubeconfig: 'x' });

    expect(o[0].object.metadata.annotations).toStrictEqual({ 'field.cattle.io/creatorId': 'u-abcde' });
    expect(JSON.stringify(o.slice(1))).not.toContain('creatorId');
  });

  it('records the Harvester cluster when it is known', () => {
    const o = buildObjects(values({ harvesterClusterId: 'c-abcde' }), { kubeconfig: 'x' });

    expect(o[0].object.metadata.annotations).toStrictEqual({ 'elemental.suse.com/harvester-cluster': 'c-abcde' });
  });

  it('ties the MachineDeployment to the cluster and its templates', () => {
    const md = byKey('workers').spec;
    const labels = { 'cluster.x-k8s.io/cluster-name': 'demo', 'cluster.x-k8s.io/deployment-name': 'demo-md-0' };

    expect(md.clusterName).toBe('demo');
    expect(md.selector.matchLabels).toStrictEqual(labels);
    expect(md.template.metadata.labels).toStrictEqual(labels);
    expect(md.template.spec.bootstrap.configRef).toStrictEqual({
      apiGroup: 'bootstrap.cluster.x-k8s.io', kind: 'RKE2ConfigTemplate', name: n.workerTemplate
    });
    expect(md.template.spec.infrastructureRef).toStrictEqual({
      apiGroup: 'infrastructure.cluster.x-k8s.io', kind: 'HarvesterMachineTemplate', name: n.workerTemplate
    });
  });

  it('records the release manifest when it is known', () => {
    const withRelease = buildObjects(values({ releaseManifest: 'registry.example/rke2-manifest:1.37.2-20.3' }), { kubeconfig: 'K' });

    expect(withRelease[0].object.metadata.annotations).toStrictEqual({ 'elemental.suse.com/release-manifest': 'registry.example/rke2-manifest:1.37.2-20.3' });
    expect(byKey('cluster').metadata.annotations).toStrictEqual({});
  });

  it('contains no status and nothing a controller owns', () => {
    objects.forEach((o) => expect(o.object.status).toBeUndefined());
  });
});

describe('access reviews and paths', () => {
  it('builds the review the page sends before it offers a control', () => {
    expect(accessReview(API.md, 'patch', 'ns1').spec.resourceAttributes).toStrictEqual({
      group: 'cluster.x-k8s.io', resource: 'machinedeployments', verb: 'patch', namespace: 'ns1'
    });
    expect(accessReview(API.cluster, 'delete', 'ns1', 'demo').spec.resourceAttributes.name).toBe('demo');
  });

  it('names a right the way it has to be granted', () => {
    expect(rightText(API.md, 'patch', 'ns1')).toBe('patch machinedeployments.cluster.x-k8s.io in namespace ns1');
    expect(rightText(READ_API.event, 'list', 'ns1')).toBe('list events in namespace ns1');
    expect(objectPath(API.md, 'ns1', 'demo-md-0')).toBe('/apis/cluster.x-k8s.io/v1beta2/namespaces/ns1/machinedeployments/demo-md-0');
  });
});

describe('collectionPath', () => {
  it('builds core and group paths', () => {
    expect(collectionPath(API.secret, 'ns')).toBe('/api/v1/namespaces/ns/secrets');
    expect(collectionPath(API.cluster, 'ns')).toBe('/apis/cluster.x-k8s.io/v1beta2/namespaces/ns/clusters');
    expect(collectionPath(API.infraMachine, 'ns')).toBe('/apis/infrastructure.cluster.x-k8s.io/v1beta1/namespaces/ns/harvestermachinetemplates');
  });
});

describe('changing the machine size of a worker pool', () => {
  const current = {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta1',
    kind:       'HarvesterMachineTemplate',
    metadata:   {
      name: 'c1-md-0', namespace: 'tenant-a', uid: 'u-1', resourceVersion: '77', labels: { 'cluster.x-k8s.io/cluster-name': 'c1' }, ownerReferences: [{ kind: 'Cluster', name: 'c1' }]
    },
    spec: {
      template: {
        spec: {
          cpu:        2,
          memory:     '8Gi',
          sshUser:    'root',
          sshKeyPair: 'agents/key',
          networks:   ['agents/vm'],
          volumes:    [{
            volumeType: 'image', imageName: 'agents/img', volumeSize: '40Gi', bootOrder: 1
          }]
        }
      }
    },
    status: { x: 1 },
  };

  it('reads the size of a template and refuses what it cannot edit', () => {
    expect(templateSize(current)).toEqual({ cpu: 2, memory: 8 });
    expect(templateSize({ spec: { template: { spec: { cpu: 2, memory: '8192Mi' } } } })).toBeNull();
    expect(templateSize(null)).toBeNull();
    expect(validSize({ cpu: 4, memory: 12 })).toBe(true);
    expect(validSize({ cpu: 0, memory: 12 })).toBe(false);
    expect(validSize({ cpu: 2, memory: 1.5 })).toBe(false);
  });

  it('writes a new template: same machine, other size, new name, nothing the server owns', () => {
    const t = resizedMachineTemplate(current, 'c1-md-0', { cpu: 2, memory: 12 }, 'k3x9');

    expect(t.metadata).toEqual({
      name: 'c1-md-0-2c12g-k3x9', namespace: 'tenant-a', labels: { 'cluster.x-k8s.io/cluster-name': 'c1' }
    });
    expect(t.spec.template.spec).toEqual({ ...current.spec.template.spec, memory: '12Gi' });
    expect(t.status).toBeUndefined();
    expect(current.spec.template.spec.memory).toBe('8Gi');
  });

  it('leaves out the empty spec.template.metadata the API server returns and refuses in a new object (seen on the lab cluster)', () => {
    const read = { ...current, spec: { template: { metadata: {}, spec: current.spec.template.spec } } };

    expect(resizedMachineTemplate(read, 'c1-md-0', { cpu: 2, memory: 12 }, 'k3x9').spec.template).not.toHaveProperty('metadata');
    const labelled = { ...current, spec: { template: { metadata: { labels: { a: 'b' } }, spec: current.spec.template.spec } } };

    expect(resizedMachineTemplate(labelled, 'c1-md-0', { cpu: 2, memory: 12 }, 'k3x9').spec.template.metadata).toEqual({ labels: { a: 'b' } });
  });

  it('keeps the name within 63 characters', () => {
    const t = resizedMachineTemplate(current, 'a'.repeat(60), { cpu: 16, memory: 128 }, 'k3x9zz');

    expect(t.metadata.name).toHaveLength(63);
    expect(t.metadata.name.endsWith('-16c128g-k3x9zz')).toBe(true);
  });

  it('points the pool at the new template with a patch of the name only', () => {
    expect(poolTemplatePatch('c1-md-0-2c12g-k3x9')).toEqual({ spec: { template: { spec: { infrastructureRef: { name: 'c1-md-0-2c12g-k3x9' } } } } });
  });
});

describe('automatic replacement in the form', () => {
  const v = values();

  it('is on by default: a health check for the worker pool, last in the list, 5 minutes, no limit', () => {
    expect(defaultValues().autoReplace).toBe(true);
    const objects = buildObjects(v, { kubeconfig: 'K' });
    const last = objects[objects.length - 1];

    expect(last.key).toBe('workerHealthCheck');
    expect(last.object).toStrictEqual({
      apiVersion: 'cluster.x-k8s.io/v1beta2',
      kind:       'MachineHealthCheck',
      metadata:   {
        name: 'demo-md-0-auto-replace', namespace: 'fleet-default', labels: { 'cluster.x-k8s.io/cluster-name': 'demo', 'elemental.suse.com/created-by': 'elemental3-ui' }
      },
      spec: {
        clusterName: 'demo',
        selector:    { matchLabels: { 'cluster.x-k8s.io/deployment-name': 'demo-md-0' } },
        checks:      {
          nodeStartupTimeoutSeconds: 1800,
          unhealthyNodeConditions:   [
            {
              type: 'Ready', status: 'False', timeoutSeconds: 300
            },
            {
              type: 'Ready', status: 'Unknown', timeoutSeconds: 300
            },
          ],
        },
      },
    });
    // It selects exactly the machines the MachineDeployment makes, and no control plane machine
    const md = objects.find((o) => o.key === 'workers')?.object;

    expect(md.spec.template.metadata.labels).toMatchObject(last.object.spec.selector.matchLabels);
    expect(last.object.spec.remediation).toBeUndefined();
  });

  it('is left out when switched off, and nothing else changes', () => {
    const on = buildObjects(v, { kubeconfig: 'K' });
    const off = buildObjects({ ...v, autoReplace: false }, { kubeconfig: 'K' });

    expect(off).toStrictEqual(on.slice(0, -1));
  });
});

// 0.7.13 (C4) and 0.7.14 (C4b, after the second lab run): load balancers and volumes from Harvester (J-DEPLOY-16),
// a registry mirror at create (J-DEPLOY-12), the identity's token named on the HarvesterCluster (J-DEPLOY-04)
describe('Harvester cloud provider and CSI driver at create', () => {
  const plain = buildObjects(values(), { kubeconfig: 'KUBECONFIG', clusterUid: 'uid-1' });
  const KC = 'apiVersion: v1\nkind: Config\nusers:\n- user:\n    token: abc\n';
  const objects = buildObjects(values({ cloudProvider: 'harvester' }), {
    kubeconfig: 'KUBECONFIG', cloudConfig: KC, clusterUid: 'uid-1'
  });
  const byKey = (key: string, list = objects) => list.find((o) => o.key === key)?.object;

  it('is off unless asked for: the objects are exactly those of before', () => {
    expect(defaultValues().cloudProvider).toBe('none');
    expect(plain.map((o) => o.key)).not.toContain('cloudConfig');
    expect(byKey('controlPlane', plain).spec.serverConfig.cloudProviderName).toBe('external');
    expect(byKey('controlPlane', plain).spec.files).toBeUndefined();
    expect(byKey('workerBootstrap', plain).spec.template.spec).toStrictEqual({ gzipUserData: false, agentConfig: { airGapped: true } });
  });

  it('tells RKE2 that Harvester is the cloud provider, so that RKE2 installs the provider and the CSI driver it ships', () => {
    expect(byKey('controlPlane').spec.serverConfig.cloudProviderName).toBe('harvester');
    expect(byKey('controlPlane').spec.serverConfig.disableComponents).toStrictEqual({ kubernetesComponents: ['cloudController'] });
  });

  it('gives every machine the credential as a file from a Secret that belongs to the cluster, never inline (the CSI node pods read it from the host)', () => {
    const file = {
      path: CLOUD_CONFIG_PATH, permissions: '0600', owner: 'root:root', contentFrom: { secret: { name: 'demo-cloud-config', key: 'cloud-config' } }
    };

    expect(byKey('cloudConfig')).toMatchObject({
      kind:     'Secret',
      metadata: {
        name:            'demo-cloud-config',
        namespace:       'fleet-default',
        ownerReferences: [{
          kind: 'Cluster', name: 'demo', uid: 'uid-1'
        }]
      },
      stringData: { 'cloud-config': KC }
    });
    expect(byKey('controlPlane').spec.files[0]).toStrictEqual(file);
    expect(byKey('workerBootstrap').spec.template.spec.files).toStrictEqual([file]);
    expect(JSON.stringify([byKey('controlPlane'), byKey('workerBootstrap')])).not.toContain('kind: Config');
    expect(objects.map((o) => o.key).indexOf('cloudConfig')).toBeLessThan(objects.map((o) => o.key).indexOf('controlPlane'));
  });

  // Second lab run, finding 1: nodes run SELinux enforcing. container_t was denied read on the host file
  // (container_var_lib_t), and write on the CSI socket of the same label.
  it('gives the cloud provider its credential as a Secret of the new cluster instead of the host file SELinux refuses', () => {
    const manifest = byKey('controlPlane').spec.files[1];
    const text = byKey('cloudConfig').stringData['secret.yaml'];

    expect(manifest).toStrictEqual({
      path: '/var/lib/rancher/rke2/server/manifests/elemental-harvester-cloud-config.yaml', permissions: '0600', owner: 'root:root', contentFrom: { secret: { name: 'demo-cloud-config', key: 'secret.yaml' } }
    });
    expect(text).toBe(cloudSecretManifest(KC));
    expect(text).toBe([
      'apiVersion: v1', 'kind: Secret', 'metadata:', `  name: ${ CLOUD_SECRET_NAME }`, '  namespace: kube-system', 'type: Opaque', 'stringData:', '  cloud-config: |',
      '    apiVersion: v1', '    kind: Config', '    users:', '    - user:', '        token: abc', ''
    ].join('\n'));
  });

  it('sets the chart values that upstream names for SELinux: the Secret for the cloud provider, spc_t for the CSI controllers, and nothing wider', () => {
    const content = byKey('controlPlane').spec.files[2].content;
    const [provider, csi] = content.split('\n---\n');

    expect(byKey('controlPlane').spec.files[2].path).toBe('/var/lib/rancher/rke2/server/manifests/elemental-harvester-cloud-provider-config.yaml');
    expect(provider).toContain('  name: harvester-cloud-provider');
    expect(provider).toContain(`    cloudConfig:\n      secretName: ${ CLOUD_SECRET_NAME }\n      secretKey: cloud-config`);
    expect(provider).toContain('        clusterName: demo');
    expect(provider).not.toContain('cloudConfigPath');
    expect(csi).toContain('  name: harvester-csi-driver');
    expect(csi).toContain('    podSecurityContext:\n      seLinuxOptions:\n        type: spc_t');
    expect(content).not.toMatch(/permissive|privileged|setenforce/i);
    expect(byKey('workerBootstrap').spec.template.spec.files).toHaveLength(1);
  });

  it('keeps kube-vip beside it with a fixed control plane address', () => {
    const fixed = buildObjects(values({ cloudProvider: 'harvester', endpointMode: 'address' }), { kubeconfig: 'K', cloudConfig: 'C' });

    expect(byKey('controlPlane', fixed).spec.files.map((f: any) => f.path.split('/').pop())).toStrictEqual(
      ['elemental-kube-vip.yaml', 'cloud-provider-config', 'elemental-harvester-cloud-config.yaml', 'elemental-harvester-cloud-provider-config.yaml']);
  });

  it('asks Harvester for the credential as the user, for a service account named after the cluster in the VM namespace', () => {
    expect(cloudConfigRequest('c-m-abc', 'demo', 'tenant')).toStrictEqual({
      url:  '/k8s/clusters/c-m-abc/v1/harvester/kubeconfig',
      data: {
        clusterRoleName: 'harvesterhci.io:cloudprovider', namespace: 'tenant', serviceAccountName: 'demo'
      },
    });
  });

  it('removes that service account with the cluster', () => {
    expect(cloudServiceAccountPath('c-m-abc', 'tenant', 'demo')).toBe('/k8s/clusters/c-m-abc/v1/harvester/serviceaccounts/tenant/demo');
  });

  it.each([
    ['a JSON string', '"apiVersion: v1\\nkind: Config\\n"'],
    ['plain text', 'apiVersion: v1\nkind: Config\n'],
    ['an object with the text in data', { data: '"apiVersion: v1\\nkind: Config\\n"' }],
  ])('reads the kubeconfig out of the answer when it is %s', (_what, answer) => {
    expect(cloudConfigText(answer)).toBe('apiVersion: v1\nkind: Config');
  });
});

// Second lab run, finding 2: the provider's own registry setting never reached a node. An Elemental node image
// installs its own registry file over what the provider wrote.
describe('a registry mirror at create', () => {
  const registry = {
    endpoint: 'registry.example.com:5000', username: 'puller', password: 'not-a-real-password', insecure: false, keep: 'http://192.168.123.232:5000'
  };
  const objects = buildObjects(values({ registry }), { kubeconfig: 'KUBECONFIG', clusterUid: 'uid-1' });
  const byKey = (key: string, list = objects) => list.find((o) => o.key === key)?.object;
  const files = [ELEMENTAL_REGISTRIES_PATH, RKE2_REGISTRIES_PATH].map((path) => ({
    path, permissions: '0600', owner: 'root:root', contentFrom: { secret: { name: 'demo-registries', key: 'registries.yaml' } }
  }));

  it('reads a host, a host with port and a URL; https unless http is said', () => {
    expect(registryEndpoint('registry.example.com')).toStrictEqual({ url: 'https://registry.example.com', host: 'registry.example.com' });
    expect(registryEndpoint(' http://10.0.0.5:5000/ ')).toStrictEqual({ url: 'http://10.0.0.5:5000', host: '10.0.0.5:5000' });
    expect(registryEndpoint('https://r.example/v2/mirror')).toStrictEqual({ url: 'https://r.example/v2/mirror', host: 'r.example' });
    expect(registryEndpoint('not a registry')).toBeNull();
    expect(registryEndpoint('ftp://r.example')).toBeNull();
    expect(registryEndpoint('')).toBeNull();
  });

  it('writes the whole registry file itself: every registry through the mirror, its credentials, and the registries that stay direct', () => {
    expect(registriesYaml(registry)).toBe([
      'mirrors:', '  "*":', '    endpoint:', '      - "https://registry.example.com:5000"',
      '  "192.168.123.232:5000":', '    endpoint:', '      - "http://192.168.123.232:5000"',
      'configs:', '  "registry.example.com:5000":', '    auth:', '      username: "puller"', '      password: "not-a-real-password"', ''
    ].join('\n'));
  });

  it('puts the file where an Elemental node image takes it from AND where RKE2 reads it, on control plane and worker machines', () => {
    expect(ELEMENTAL_REGISTRIES_PATH).toBe('/var/lib/elemental/kubernetes/registries.yaml');
    expect(RKE2_REGISTRIES_PATH).toBe('/etc/rancher/rke2/registries.yaml');
    expect(byKey('controlPlane').spec.files).toStrictEqual(files);
    expect(byKey('workerBootstrap').spec.template.spec.files).toStrictEqual(files);
  });

  it('does not use the own registry setting of the bootstrap provider, which the node image overwrites', () => {
    expect(byKey('controlPlane').spec.privateRegistriesConfig).toBeUndefined();
    expect(byKey('workerBootstrap').spec.template.spec.privateRegistriesConfig).toBeUndefined();
  });

  it('keeps the file in a Secret that belongs to the cluster, written before the machines are; no other object carries the password', () => {
    expect(byKey('registries')).toMatchObject({
      kind: 'Secret', metadata: { name: 'demo-registries', ownerReferences: [{ uid: 'uid-1' }] }, stringData: { 'registries.yaml': registriesYaml(registry) }
    });
    expect(objects.map((o) => o.key).indexOf('registries')).toBeLessThan(objects.map((o) => o.key).indexOf('controlPlane'));
    expect(JSON.stringify(objects.filter((o) => o.key !== 'registries'))).not.toContain('not-a-real-password');
  });

  it('a mirror without credentials has no configs; http and "do not verify" are kept; the mirror itself is not listed twice', () => {
    expect(registriesYaml({ endpoint: 'http://10.0.0.5:5000' })).toBe('mirrors:\n  "*":\n    endpoint:\n      - "http://10.0.0.5:5000"\n');
    expect(registriesYaml({ endpoint: 'r.example', insecure: true })).toBe('mirrors:\n  "*":\n    endpoint:\n      - "https://r.example"\nconfigs:\n  "r.example":\n    tls:\n      insecure_skip_verify: true\n');
    expect(registriesYaml({ endpoint: 'http://192.168.123.232:5000', keep: '192.168.123.232:5000, http://10.0.0.9:5000\nnot a registry' }))
      .toBe('mirrors:\n  "*":\n    endpoint:\n      - "http://192.168.123.232:5000"\n  "10.0.0.9:5000":\n    endpoint:\n      - "http://10.0.0.9:5000"\n');
    expect(keptRegistries('a.example, a.example\nhttp://b.example:5000').map((k) => k.url)).toStrictEqual(['https://a.example', 'http://b.example:5000']);
  });

  it('with the cloud provider as well, a worker gets both files lists in one', () => {
    const both = buildObjects(values({ registry, cloudProvider: 'harvester' }), { kubeconfig: 'K', cloudConfig: 'C' });

    expect(byKey('workerBootstrap', both).spec.template.spec.files.map((f: any) => f.path)).toStrictEqual([CLOUD_CONFIG_PATH, ELEMENTAL_REGISTRIES_PATH, RKE2_REGISTRIES_PATH]);
    expect(byKey('controlPlane', both).spec.files).toHaveLength(5);
  });

  it('changes nothing without a mirror, and refuses values that cannot work', () => {
    const none = buildObjects(values(), { kubeconfig: 'K' });

    expect(byKey('controlPlane', none).spec.files).toBeUndefined();
    expect(none.map((o) => o.key)).not.toContain('registries');
    expect(registriesYaml(undefined)).toBeNull();
    expect(validate(values({ registry }))).toStrictEqual([]);
    expect(validate(values({ registry: { endpoint: 'not a registry' } })).map((e) => e.code)).toStrictEqual(['registryEndpoint']);
    expect(validate(values({ registry: { endpoint: '', username: 'u' } })).map((e) => e.code)).toStrictEqual(['registryWithoutEndpoint']);
    expect(validate(values({ registry: { endpoint: 'r.example', password: 'p' } })).map((e) => e.code)).toStrictEqual(['registryUser']);
    expect(validate(values({ registry: { endpoint: 'r.example', keep: 'ok.example, not a registry' } })).map((e) => e.code)).toStrictEqual(['registryKeep']);
  });
});

// Second lab run, finding 3: a tenant may create and delete Secrets on the management cluster, not read them
describe('the token of the identity is named on the HarvesterCluster', () => {
  const KC = 'users:\n- user:\n    token: "kubeconfig-u-abcde12345:not-a-real-token-value"\n';

  it('writes the name of the Rancher token, and nothing of its secret part, when the identity Secret is written', () => {
    const objects = buildObjects(values(), { kubeconfig: KC, clusterUid: 'uid-1' });
    const infra = objects.find((o) => o.key === 'infraCluster')?.object;

    expect(infra.metadata.annotations).toStrictEqual({ [IDENTITY_TOKEN_ANNOTATION]: 'kubeconfig-u-abcde12345' });
    expect(JSON.stringify(objects.filter((o) => o.key !== 'identity'))).not.toContain('not-a-real-token-value');
  });

  it('writes no annotation for a kubeconfig without a Rancher token', () => {
    expect(identityTokenName('token: eyJhbGciOi.x.y')).toBe('');
    expect(buildObjects(values(), { kubeconfig: 'KUBECONFIG' }).find((o) => o.key === 'infraCluster')?.object.metadata.annotations).toBeUndefined();
  });

  // First lab run of 0.7.14: a cluster made by the form had no annotation. Rancher 2.12 and later spell the tokens
  // of the kubeconfigs they make ext/<name>:<secret>, which 0.7.14 did not read as a token.
  it('reads the token name in both spellings, and never anything else', () => {
    expect(identityTokenName('    token: "kubeconfig-u-abcde12345:secret"')).toBe('kubeconfig-u-abcde12345');
    expect(identityTokenName('    token: ext/kubeconfig-x7k2p-tkn9q:secret')).toBe('ext/kubeconfig-x7k2p-tkn9q');
    expect(identityTokenName('    token: other/kubeconfig-x7k2p:secret')).toBe('');
    expect(identityTokenName('    token: ext/../v3/tokens:secret')).toBe('');
    expect(identityTokenName('')).toBe('');
  });

  it('writes what Rancher said about the identity when it made it: the name of the kubeconfig object and when it expires', () => {
    const KCX = 'users:\n- user:\n    token: ext/kubeconfig-x7k2p-tkn9q:not-a-real-token-value\n';
    const objects = buildObjects(values(), {
      kubeconfig: KCX, identity: { name: 'kubeconfig-x7k2p', expiresAt: '2027-01-08T12:37:12Z' }, clusterUid: 'uid-1'
    });

    expect(objects.find((o) => o.key === 'infraCluster')?.object.metadata.annotations).toStrictEqual({
      [IDENTITY_TOKEN_ANNOTATION]: 'ext/kubeconfig-x7k2p-tkn9q', [IDENTITY_KUBECONFIG_ANNOTATION]: 'kubeconfig-x7k2p', [IDENTITY_EXPIRES_ANNOTATION]: '2027-01-08T12:37:12Z'
    });
    expect(JSON.stringify(objects.filter((o) => o.key !== 'identity'))).not.toContain('not-a-real-token-value');
  });

  it('computes the expiry of a kubeconfig object from its creation time and its lifetime in seconds', () => {
    expect(identityRecord({
      metadata: { name: 'k1', creationTimestamp: '2026-12-09T12:37:12Z' }, spec: { ttl: 2592000 }, status: { value: 'KC' }
    })).toStrictEqual({
      kubeconfig: 'KC', name: 'k1', expiresAt: '2027-01-08T12:37:12Z'
    });
    expect(identityRecord({
      metadata: { name: 'k1', creationTimestamp: '2026-12-09T12:37:12Z' }, spec: {}, status: { value: 'KC' }
    }).expiresAt).toBe('');
    expect(identityRecord(null)).toStrictEqual({
      kubeconfig: '', name: '', expiresAt: ''
    });
  });
});
