import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { buildObjects, defaultValues, kubeVipManifest, registriesYaml } from '../objects';
import {
  autoReplaceTopology, buildClassObjects, classOption, relabelTopology, resizeTopology, rotateTopology, scheduleTopology
} from '../topology';

const CLASS = require('./clusterclass-elemental3-harvester.json');

/**
 * The same form values as objects written one by one and as one Cluster of the class. With E3P_CLASS_CASES set to
 * a directory, both are written there: the project's offline check (clusterclass/check/run.sh) runs the Clusters
 * through Cluster API's own code and compares what the topology controller would create with what the form
 * builds (compare-with-form.py). Without it, only the shape is checked here.
 *
 *   E3P_CLASS_CASES=<project>/clusterclass/check/ui jest -c pkg/elemental3/jest.config.js topology-cases
 */
const base = {
  ...defaultValues(), namespace: 'tenant', vmNamespace: 'agents', image: 'agents/e3p-start', kubernetesVersion: 'v1.37.2+rke2r1', network: 'agents/vm-net', sshKeyPair: 'agents/key'
};
const CASES: Record<string, any> = {
  'ui-default': {
    ...base,
    name:         'uidefault',
    controlPlane: {
      count: 3, cpu: 2, memory: 4, disk: 40
    },
    workers: {
      count: 2, cpu: 2, memory: 4, disk: 40
    }
  },
  'ui-everything': {
    ...base,
    name:               'uifull',
    endpointMode:       'address',
    controlPlaneHost:   '192.168.123.50',
    cloudProvider:      'harvester',
    autoReplace:        true,
    autoReplaceMinutes: 10,
    controlPlane:       {
      count: 3, cpu: 4, memory: 8, disk: 60
    },
    workers: {
      count: 2, cpu: 8, memory: 16, disk: 40
    },
    registry: {
      endpoint: 'https://mirror.example.com:5000', username: 'u', password: 'not-a-real-password', insecure: true, keep: 'http://192.168.123.232:5000'
    },
  },
  'ui-no-workers': {
    ...base,
    name:         'uismall',
    autoReplace:  false,
    controlPlane: {
      count: 1, cpu: 2, memory: 4, disk: 40
    },
    workers: {
      count: 0, cpu: 2, memory: 4, disk: 40
    }
  },
};

describe('the form\'s values as a class-made cluster', () => {
  const option = classOption(CLASS);
  const dir = process.env.E3P_CLASS_CASES || '';
  const form: any = {};

  Object.keys(CASES).forEach((name) => {
    it(`${ name }: one Cluster, in the same namespace as the Secrets it needs`, () => {
      const v = CASES[name];
      const objects = buildClassObjects(v, { kubeconfig: 'KUBECONFIG', cloudConfig: 'CLOUDCONFIG' }, option);
      const cluster = objects[0].object;

      expect(objects.filter((o) => o.api.kind !== 'Secret')).toHaveLength(1);
      objects.forEach((o) => expect(o.object.metadata.namespace).toBe('tenant'));
      form[name] = {
        objects: buildObjects(v, { kubeconfig: 'KUBECONFIG', cloudConfig: 'CLOUDCONFIG' }), registries: registriesYaml(v.registry), kubeVip: kubeVipManifest(v.controlPlaneHost || '')
      };
      if (dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${ name }.yaml`), `# Written by the extension's unit test topology-cases (buildClassObjects). JSON is YAML.\n${ JSON.stringify(cluster, null, 1) }\n`);
      }
    });
  });

  it('ui-after-create: what the cluster page writes later is still a Cluster the class accepts', () => {
    const c = buildClassObjects(CASES['ui-default'], { kubeconfig: 'KUBECONFIG' }, option)[0].object;
    const apply = (patch: any[]) => {
      c.spec.topology = patch[1].value;
    };

    c.metadata.name = 'uilater';
    apply(resizeTopology(c, 'md-0', { cpu: 8, memory: 16 }, 40));
    apply(relabelTopology(c, 'md-0', ['tier=web', 'example.com/zone=a']));
    apply(autoReplaceTopology(c, 'md-0', true, 10));
    apply(rotateTopology(c, 'all', '2026-12-09T15:00:00Z'));
    apply(scheduleTopology(c, '0 */6 * * *', 8, {
      endpoint: 's3.example.com:9000', bucket: 'snaps', folder: 'later', region: '', skipTlsVerify: false, secretName: 'uilater-etcd-s3-abc'
    } as any, { name: 'uilater-etcd-s3-ca-def' }));
    expect(c.spec.topology.variables.map((x: any) => x.name)).toContain('etcdSnapshots');
    if (dir) {
      writeFileSync(join(dir, 'ui-after-create.yaml'), `# Written by the extension's unit test topology-cases (the page's later writes). JSON is YAML.\n${ JSON.stringify(c, null, 1) }\n`);
    }
  });

  it('writes the form\'s own objects beside them when asked', () => {
    expect(Object.keys(form)).toHaveLength(3);
    if (dir) {
      writeFileSync(join(dir, 'form-objects.json'), JSON.stringify(form, null, 1));
    }
  });
});
