import {
  controlPlaneReplaceGuard,
  DEFAULT_SNAPSHOT_CRON, ROTATED_ANNOTATION, oldestCertificates, SNAPSHOT_IMAGE, invalidS3, s3Secret, sameS3, healthCheck, healthCheckFor, healthCheckName, healthCheckSummary, lastRotation, parseLabels,
  poolBootstrapPatch, poolLabels, relabelledBootstrapTemplate, rotatePatches, rotationProgress, rotationStamp, sameLabels, schedulePatch,
  sizeText, snapshotJob, snapshotJobState, snapshotRows, snapshotSchedule, validCron, validMinutes, validRetention,
  SNAPSHOT_DELETE_LABEL, SNAPSHOT_DELETE_NAMES, onDemandSnapshots, pemCertificates, s3CaSecret, snapshotDeleteJob, snapshotDeletes, validSnapshotName
} from '../manage';

describe('automatic replacement', () => {
  const check = healthCheck('demo', 'ns', 'demo-md-0', 7);

  it('names the check after the pool, within 63 characters', () => {
    expect(healthCheckName('demo-md-0')).toBe('demo-md-0-auto-replace');
    expect(healthCheckName('p'.repeat(63))).toHaveLength(63);
    expect(healthCheckName('p'.repeat(63)).endsWith('-auto-replace')).toBe(true);
  });

  it('uses the minutes for both node conditions', () => {
    expect(check.spec.checks.unhealthyNodeConditions.map((c: any) => `${ c.status }:${ c.timeoutSeconds }`)).toStrictEqual(['False:420', 'Unknown:420']);
  });

  it('accepts whole minutes from 1 to a day', () => {
    expect([1, 5, 1440].every(validMinutes)).toBe(true);
    expect([0, -1, 1.5, 1441, NaN].some(validMinutes)).toBe(false);
  });

  it('finds the check of a pool whoever wrote it, and not that of another pool or cluster', () => {
    const other = healthCheck('demo', 'ns', 'demo-md-1');
    const foreign = healthCheck('other', 'ns', 'demo-md-0');
    const byHand = { metadata: { name: 'mine' }, spec: { clusterName: 'demo', selector: { matchLabels: { 'cluster.x-k8s.io/deployment-name': 'demo-md-0' } } } };

    expect(healthCheckFor([other, foreign, check], 'demo', 'demo-md-0')).toBe(check);
    expect(healthCheckFor([other, byHand], 'demo', 'demo-md-0')).toBe(byHand);
    expect(healthCheckFor([other, foreign], 'demo', 'demo-md-0')).toBeUndefined();
    expect(healthCheckFor(null, 'demo', 'demo-md-0')).toBeUndefined();
  });

  it('summarises what the controller reports', () => {
    expect(healthCheckSummary(undefined)).toBeNull();
    expect(healthCheckSummary(check)).toStrictEqual({
      name: 'demo-md-0-auto-replace', minutes: 7, expected: undefined, healthy: undefined, remediating: true
    });
    expect(healthCheckSummary({
      ...check,
      status: {
        expectedMachines: 2, currentHealthy: 1, conditions: [{ type: 'RemediationAllowed', status: 'False' }]
      }
    })).toMatchObject({
      expected: 2, healthy: 1, remediating: false
    });
    expect(healthCheckSummary({ metadata: { name: 'x' }, spec: {} })).toMatchObject({ minutes: 0 });
  });
});

describe('node labels', () => {
  it('reads key=value separated by commas, blanks or line ends; a repeated key keeps its last value', () => {
    expect(parseLabels('tier=db, zone=a\nrack=r1  tier=web')).toStrictEqual({ labels: ['tier=web', 'zone=a', 'rack=r1'], errors: [] });
    expect(parseLabels('')).toStrictEqual({ labels: [], errors: [] });
    expect(parseLabels('example.com/role=edge,empty=').labels).toStrictEqual(['example.com/role=edge', 'empty=']);
  });

  it.each([
    ['tier', 'syntax'],
    ['=db', 'syntax'],
    ['-tier=db', 'key'],
    ['Example.com/role=x', 'key'],
    [`${ 'k'.repeat(64) }=x`, 'key'],
    ['tier=db!', 'value'],
    [`tier=${ 'v'.repeat(64) }`, 'value'],
    ['node-role.kubernetes.io/worker=true', 'reserved'],
    ['kubernetes.io/hostname=x', 'reserved'],
    ['topology.k8s.io/zone=a', 'reserved'],
  ])('refuses %s (%s)', (entry, code) => {
    const first = entry.split(' ')[0];
    const res = parseLabels(entry);

    expect(res.errors.some((e) => e.code === code)).toBe(true);
    expect(res.labels).not.toContain(first);
  });

  const current = {
    apiVersion: 'bootstrap.cluster.x-k8s.io/v1beta2',
    kind:       'RKE2ConfigTemplate',
    metadata:   {
      name: 'demo-worker', namespace: 'ns', uid: 'u', resourceVersion: '5', labels: { 'cluster.x-k8s.io/cluster-name': 'demo' }, ownerReferences: [{ kind: 'Cluster' }]
    },
    spec: { template: { metadata: {}, spec: { gzipUserData: false, agentConfig: { airGapped: true } } } },
  };

  it('reads the labels of a bootstrap template', () => {
    expect(poolLabels(current)).toStrictEqual([]);
    expect(poolLabels({ spec: { template: { spec: { agentConfig: { nodeLabels: ['a=b'] } } } } })).toStrictEqual(['a=b']);
    expect(sameLabels(['a=b', 'c=d'], ['c=d', 'a=b'])).toBe(true);
    expect(sameLabels(['a=b'], ['a=c'])).toBe(false);
  });

  it('writes a new template: same configuration, the labels, a new name, nothing the server owns', () => {
    const t = relabelledBootstrapTemplate(current, 'demo-md-0', ['tier=db'], 'abc');

    expect(t).toStrictEqual({
      apiVersion: 'bootstrap.cluster.x-k8s.io/v1beta2',
      kind:       'RKE2ConfigTemplate',
      metadata:   {
        name: 'demo-md-0-labels-abc', namespace: 'ns', labels: { 'cluster.x-k8s.io/cluster-name': 'demo' }
      },
      spec: { template: { spec: { gzipUserData: false, agentConfig: { airGapped: true, nodeLabels: ['tier=db'] } } } },
    });
    // The current template is not changed
    expect(current.spec.template.spec.agentConfig).toStrictEqual({ airGapped: true });
    expect(relabelledBootstrapTemplate(current, 'p'.repeat(63), [], 'abc').metadata.name).toHaveLength(63);
  });

  it('removes the field when the last label is removed', () => {
    const labelled = relabelledBootstrapTemplate(current, 'demo-md-0', ['tier=db'], 'a');

    expect(relabelledBootstrapTemplate(labelled, 'demo-md-0', [], 'b').spec.template.spec.agentConfig).toStrictEqual({ airGapped: true });
  });

  it('points the pool at the template with one patch that touches nothing else', () => {
    expect(poolBootstrapPatch('demo-md-0-labels-abc')).toStrictEqual({ spec: { template: { spec: { bootstrap: { configRef: { name: 'demo-md-0-labels-abc' } } } } } });
  });
});

describe('certificate rotation', () => {
  const stamp = rotationStamp(new Date('2026-11-26T06:00:00.123Z'));

  it('stamps whole seconds', () => {
    expect(stamp).toBe('2026-11-26T06:00:00Z');
  });

  it('asks the control plane first, then every worker pool, each with one patch', () => {
    expect(rotatePatches('all', 'demo-cp', ['demo-md-0', 'demo-md-1'], stamp)).toStrictEqual([
      {
        api:   expect.objectContaining({ resource: 'rke2controlplanes' }),
        name:  'demo-cp',
        patch: { spec: { agentConfig: { nodeAnnotations: { [ROTATED_ANNOTATION]: stamp } } } }
      },
      {
        api: expect.objectContaining({ resource: 'machinedeployments' }), name: 'demo-md-0', patch: { spec: { rollout: { after: stamp } } }
      },
      {
        api: expect.objectContaining({ resource: 'machinedeployments' }), name: 'demo-md-1', patch: { spec: { rollout: { after: stamp } } }
      },
    ]);
  });

  it('keeps to the scope', () => {
    expect(rotatePatches('controlPlane', 'demo-cp', ['demo-md-0'], stamp).map((p) => p.name)).toStrictEqual(['demo-cp']);
    expect(rotatePatches('workers', 'demo-cp', ['demo-md-0'], stamp).map((p) => p.name)).toStrictEqual(['demo-md-0']);
  });

  it('estimates the oldest certificates from the node that joined first', () => {
    expect(oldestCertificates(null)).toBeNull();
    expect(oldestCertificates([{ metadata: { name: 'x' } }])).toBeNull();
    expect(oldestCertificates([
      { metadata: { name: 'b', creationTimestamp: '2026-11-26T06:00:00Z' } },
      { metadata: { name: 'a', creationTimestamp: '2026-03-01T10:00:00Z' } },
    ])).toStrictEqual({
      node: 'a', issued: '2026-03-01', expires: '2027-03-01'
    });
  });

  it('reads the last request back from the objects', () => {
    expect(lastRotation(null, [])).toStrictEqual({ controlPlane: '', workers: '' });
    expect(lastRotation(
      { spec: { agentConfig: { nodeAnnotations: { [ROTATED_ANNOTATION]: stamp } } } },
      [{ spec: { rollout: { after: '2026-11-25T00:00:00Z' } } }, { spec: { rollout: { after: stamp } } }, { spec: {} }]
    )).toStrictEqual({ controlPlane: stamp, workers: stamp });
  });

  it('counts progress from the machines: created after the request and running is replaced', () => {
    const m = (role: string, created: string, phase = 'Running') => ({
      role, created, phase
    });
    const before = '2026-11-26T05:00:00Z';
    const after = '2026-11-26T06:05:00Z';

    expect(rotationProgress('', [], 'worker', 2)).toBeNull();
    expect(rotationProgress(stamp, [m('worker', before), m('worker', before), m('controlPlane', before)], 'worker', 2)).toStrictEqual({
      replaced: 0, wanted: 2, old: 2, done: false
    });
    expect(rotationProgress(stamp, [m('worker', before), m('worker', after), m('worker', after, 'Provisioning')], 'worker', 2)).toStrictEqual({
      replaced: 1, wanted: 2, old: 1, done: false
    });
    expect(rotationProgress(stamp, [m('worker', after), m('worker', stamp)], 'worker', 2)).toStrictEqual({
      replaced: 2, wanted: 2, old: 0, done: true
    });
    // New machines are up but an old one is still being drained: not done
    expect(rotationProgress(stamp, [m('controlPlane', after), m('controlPlane', before, 'Deleting')], 'controlPlane', 1)?.done).toBe(false);
  });
});

describe('etcd snapshots', () => {
  it('lists what RKE2 recorded, newest first', () => {
    const rows = snapshotRows([
      {
        metadata: { name: 'local-etcd-snapshot-cp1-1' },
        spec:     {
          snapshotName: 'etcd-snapshot-cp1-1', nodeName: 'cp1', location: 'file:///var/lib/rancher/rke2/server/db/snapshots/etcd-snapshot-cp1-1'
        },
        status: {
          size: 5242880, creationTime: '2026-11-26T00:00:00Z', readyToUse: true
        }
      },
      {
        metadata: { name: 's3-on-demand-cp1-2' },
        spec:     {
          snapshotName: 'on-demand-cp1-2', nodeName: 'cp1', location: 's3://bucket/on-demand-cp1-2', s3: { bucket: 'bucket' }
        },
        status: { creationTime: '2026-11-26T06:00:00Z', error: { message: 'no such bucket' } }
      },
    ]);

    expect(rows.map((r) => r.name)).toStrictEqual(['on-demand-cp1-2', 'etcd-snapshot-cp1-1']);
    expect(rows[0]).toMatchObject({
      s3: true, ready: false, error: 'no such bucket', size: 0
    });
    expect(rows[1]).toMatchObject({
      node: 'cp1', s3: false, ready: true, size: 5242880
    });
    expect(snapshotRows(null)).toStrictEqual([]);
    expect(sizeText(5242880)).toBe('5.0 MiB');
    expect(sizeText(2000)).toBe('2 KiB');
    expect(sizeText(0)).toBe('');
  });

  it('shows RKE2 defaults when the control plane states nothing', () => {
    expect(snapshotSchedule({ spec: { serverConfig: {} } })).toStrictEqual({
      enabled: true, cron: DEFAULT_SNAPSHOT_CRON, retention: 5, stated: false, s3: '', s3Config: null, s3CaSecret: ''
    });
    expect(snapshotSchedule({
      spec: {
        serverConfig: {
          etcd: {
            backupConfig: {
              scheduleCron: '0 */6 * * *', retention: '10', s3: { endpoint: 's3.example.com', bucket: 'b' }
            }
          }
        }
      }
    })).toStrictEqual({
      enabled:   true,
      cron:      '0 */6 * * *',
      retention: 10,
      stated:    true,
      s3:        's3.example.com/b',
      s3Config:  {
        endpoint: 's3.example.com', bucket: 'b', folder: '', region: '', skipTlsVerify: true
      },
      s3CaSecret: '',
    });
    expect(snapshotSchedule({ spec: { serverConfig: { etcd: { backupConfig: { disableAutomaticSnapshots: true } } } } }).enabled).toBe(false);
  });

  it('checks the cron text and the retention', () => {
    expect(['0 */12 * * *', '*/30 * * * *', '15 1,13 * * 1-5', ' 0  3 * * * '].every(validCron)).toBe(true);
    expect(['', '* * * *', '0 */12 * * * *', '@daily', '0 3 * * mon', 'a b c d e'].some(validCron)).toBe(false);
    expect([1, 5, 1000].every(validRetention)).toBe(true);
    expect([0, 1.5, 1001].some(validRetention)).toBe(false);
  });

  it('patches only the two fields, retention as text (the provider declares a string)', () => {
    expect(schedulePatch(' 0  */6 * * * ', 10)).toStrictEqual({ spec: { serverConfig: { etcd: { backupConfig: { scheduleCron: '0 */6 * * *', retention: '10' } } } } });
  });

  const target = {
    endpoint: 's3.example.com:9000', bucket: 'snapshots', folder: 'demo', region: '', skipTlsVerify: true
  };

  it('checks an S3 target and compares two', () => {
    expect(invalidS3(target)).toStrictEqual([]);
    expect(invalidS3({
      ...target, endpoint: 'https://s3.example.com', bucket: 'B'
    })).toStrictEqual(['endpoint', 'bucket']);
    expect(invalidS3({
      ...target, endpoint: '', bucket: ''
    })).toStrictEqual(['endpoint', 'bucket']);
    expect(sameS3(null, null)).toBe(true);
    expect(sameS3(target, { ...target })).toBe(true);
    expect(sameS3(target, null)).toBe(false);
    expect(sameS3(target, { ...target, folder: 'other' })).toBe(false);
  });

  it('leaves, sets or removes the S3 target', () => {
    expect(schedulePatch('0 3 * * *', 5).spec.serverConfig.etcd.backupConfig).not.toHaveProperty('s3');
    expect(schedulePatch('0 3 * * *', 5, null).spec.serverConfig.etcd.backupConfig.s3).toBeNull();
    expect(schedulePatch('0 3 * * *', 5, {
      ...target, secretName: 'demo-etcd-s3-abc', secretNamespace: 'ns'
    }).spec.serverConfig.etcd.backupConfig.s3).toStrictEqual({
      endpoint: 's3.example.com:9000', bucket: 'snapshots', folder: 'demo', region: null, enforceSslVerify: false, s3CredentialSecret: { name: 'demo-etcd-s3-abc', namespace: 'ns' }
    });
  });

  it('writes the keys into a Secret the Cluster owns, under the names the RKE2 provider reads', () => {
    const secret = s3Secret('demo', 'ns', 'uid-1', 'AK', 'SK', 'abc');

    expect(secret.metadata.name).toBe('demo-etcd-s3-abc');
    expect(secret.metadata.ownerReferences).toStrictEqual([{
      apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Cluster', name: 'demo', uid: 'uid-1'
    }]);
    expect(secret.stringData).toStrictEqual({ aws_access_key_id: 'AK', aws_secret_access_key: 'SK' });
    expect(s3Secret('c'.repeat(63), 'ns', '', 'AK', 'SK', 'abc').metadata.name).toHaveLength(63);
  });

  it('writes a Job that runs the node\'s own rke2 on a control plane node and removes itself', () => {
    const job = snapshotJob('abc', 'example/image:1');
    const pod = job.spec.template.spec;

    expect(job.metadata).toMatchObject({ name: 'elemental-etcd-snapshot-abc', namespace: 'kube-system' });
    expect(job.spec.backoffLimit).toBe(0);
    expect(job.spec.ttlSecondsAfterFinished).toBe(3600);
    expect(pod.nodeSelector).toStrictEqual({ 'node-role.kubernetes.io/etcd': 'true' });
    expect(pod.containers[0].image).toBe('example/image:1');
    expect(pod.containers[0].command.slice(0, 3)).toStrictEqual(['nsenter', '-t', '1']);
    expect(snapshotJob('abc').spec.template.spec.containers[0].image).toBe(SNAPSHOT_IMAGE);
    expect(pod.containers[0].command[pod.containers[0].command.length - 1]).toContain('rke2 etcd-snapshot save --name on-demand');
  });

  it('reads the state of the Job', () => {
    expect(snapshotJobState({ status: {} })).toBe('running');
    expect(snapshotJobState({ status: { succeeded: 1 } })).toBe('done');
    expect(snapshotJobState({ status: { failed: 1 } })).toBe('failed');
    expect(snapshotJobState({ status: { conditions: [{ type: 'Failed', status: 'True' }] } })).toBe('failed');
  });
});

describe('CA certificate of the S3 endpoint', () => {
  const body = `${ 'MIIBhTCCASugAwIBAgIQIRi6zePL6mKjOipn+dNuaTAKBggqhkjOPQQDAjASMRAw'.repeat(1) }\n${ 'DgYDVQQKEwdBY21lIENvMB4XDTE3MTAyMDE5NDMwNloXDTE4MTAyMDE5NDMwNlow' }\n`;
  const pem = `-----BEGIN CERTIFICATE-----\n${ body }-----END CERTIFICATE-----\n`;

  it('counts the certificates of a PEM text', () => {
    expect(pemCertificates(pem)).toBe(1);
    expect(pemCertificates(`${ pem }\n${ pem }`)).toBe(2);
    expect(pemCertificates(`  ${ pem }  `)).toBe(1);
  });

  it('refuses what is not only certificates', () => {
    expect(pemCertificates('')).toBe(0);
    expect(pemCertificates('not a certificate')).toBe(0);
    expect(pemCertificates(`${ pem }trailing text`)).toBe(0);
    expect(pemCertificates(`${ pem }-----BEGIN PRIVATE KEY-----\n${ body }-----END PRIVATE KEY-----\n`)).toBe(0);
    expect(pemCertificates('-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----')).toBe(0);
  });

  it('writes the certificate to a Secret of its own under the key the RKE2 provider reads, owned by the Cluster', () => {
    const s = s3CaSecret('demo', 'ns', 'uid-1', `\n${ pem }\n`, 'abc');

    expect(s.metadata.name).toBe('demo-etcd-s3-ca-abc');
    expect(s.metadata.ownerReferences).toStrictEqual([{
      apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Cluster', name: 'demo', uid: 'uid-1'
    }]);
    expect(s.stringData).toStrictEqual({ 'ca.pem': pem });
    expect(s3CaSecret('c'.repeat(80), 'ns', '', pem, 'abc').metadata.name).toHaveLength(63);
  });

  it('reads the name of the CA Secret from the control plane object', () => {
    const cp = (s3: any) => ({ spec: { serverConfig: { etcd: { backupConfig: { s3 } } } } });

    expect(snapshotSchedule(cp({
      endpoint: 'h:9000', bucket: 'b', endpointCAsecret: { name: 'demo-etcd-s3-ca-abc', namespace: 'ns' }
    })).s3CaSecret).toBe('demo-etcd-s3-ca-abc');
    expect(snapshotSchedule(cp({ endpoint: 'h:9000', bucket: 'b' })).s3CaSecret).toBe('');
    expect(snapshotSchedule({}).s3CaSecret).toBe('');
  });

  it('sets, keeps and removes the reference in the patch of the schedule', () => {
    const target = {
      endpoint: 'h:9000', bucket: 'b', folder: '', region: '', skipTlsVerify: false, secretName: 'keys', secretNamespace: 'ns'
    };
    const s3 = (p: any) => p.spec.serverConfig.etcd.backupConfig.s3;

    // The target stays: only the reference is patched
    expect(s3(schedulePatch('0 0 * * *', 5, undefined, { name: 'ca', namespace: 'ns' }))).toStrictEqual({ endpointCAsecret: { name: 'ca', namespace: 'ns' } });
    expect(s3(schedulePatch('0 0 * * *', 5, undefined, null))).toStrictEqual({ endpointCAsecret: null });
    expect(s3(schedulePatch('0 0 * * *', 5))).toBeUndefined();
    // A new target with a certificate, verification on
    expect(s3(schedulePatch('0 0 * * *', 5, target, { name: 'ca', namespace: 'ns' }))).toMatchObject({
      endpoint: 'h:9000', enforceSslVerify: true, endpointCAsecret: { name: 'ca', namespace: 'ns' }
    });
    expect('endpointCAsecret' in s3(schedulePatch('0 0 * * *', 5, target))).toBe(false);
    // No target: nothing to verify
    expect(s3(schedulePatch('0 0 * * *', 5, null, { name: 'ca', namespace: 'ns' }))).toBeNull();
  });
});

describe('deleting a snapshot taken on request', () => {
  const row = (name: string, node: string, s3: boolean) => ({
    name, node, location: s3 ? `s3://b/${ name }` : `file:///var/lib/rancher/rke2/server/db/snapshots/${ name }`, s3, size: 1, created: '2026-12-01T10:00:00Z', ready: true, error: ''
  });

  it('accepts RKE2\'s snapshot names and nothing a shell would read as more', () => {
    expect(validSnapshotName('on-demand-demo-cp-abcde-1796120000')).toBe(true);
    expect(['', 'a b', 'a;rm -rf /', '$(x)', '-rf', 'a/b', 'a`b`', `a\nb`].some(validSnapshotName)).toBe(false);
  });

  it('lists one entry per snapshot taken on request, on the node, in the bucket or both; no scheduled ones', () => {
    expect(onDemandSnapshots([
      row('on-demand-cp1-1', 'cp1', false), row('on-demand-cp1-1', 'cp1', true),
      row('on-demand-gone-2', 'gone', true),
      row('on-demand-cp1-3', 'cp1', false),
      row('etcd-snapshot-cp1-4', 'cp1', false), row('etcd-snapshot-cp1-4', 'cp1', true),
      row('on-demand-x;y', 'cp1', false),
    ])).toStrictEqual([
      {
        name: 'on-demand-cp1-1', node: 'cp1', onNode: true, inS3: true
      },
      {
        name: 'on-demand-gone-2', node: '', onNode: false, inS3: true
      },
      {
        name: 'on-demand-cp1-3', node: 'cp1', onNode: true, inS3: false
      },
    ]);
  });

  it('runs rke2 etcd-snapshot delete on the node that has the file', () => {
    const job = snapshotDeleteJob('on-demand-cp1-1', 'cp1', 'abc');
    const pod = job.spec.template.spec;

    expect(job.metadata.name).toBe('elemental-etcd-snapshot-delete-abc');
    expect(job.metadata.namespace).toBe('kube-system');
    expect(job.metadata.labels[SNAPSHOT_DELETE_LABEL]).toBe('true');
    expect(job.metadata.annotations[SNAPSHOT_DELETE_NAMES]).toBe('on-demand-cp1-1');
    expect(pod.nodeSelector).toStrictEqual({ 'node-role.kubernetes.io/etcd': 'true', 'kubernetes.io/hostname': 'cp1' });
    expect(pod.containers[0].command.slice(-1)[0]).toMatch(/ rke2 etcd-snapshot delete on-demand-cp1-1$/);
    expect(pod.containers[0].command.slice(0, 3)).toStrictEqual(['nsenter', '-t', '1']);
    expect(job.spec.backoffLimit).toBe(0);
  });

  it('runs on any server node for a snapshot that is only in the bucket, and is not a snapshot job', () => {
    const job = snapshotDeleteJob('on-demand-gone-2', '', 'abc');

    expect(job.spec.template.spec.nodeSelector).toStrictEqual({ 'node-role.kubernetes.io/etcd': 'true' });
    expect('elemental.suse.com/etcd-snapshot' in job.metadata.labels).toBe(false);
    expect('elemental.suse.com/etcd-snapshot' in job.spec.template.metadata.labels).toBe(false);
  });

  it('refuses a name that is not a snapshot name', () => {
    expect(() => snapshotDeleteJob('x; reboot', 'cp1', 'abc')).toThrow('not a snapshot name');
  });

  it('knows which snapshots a delete job is working on or failed for; the newest job counts', () => {
    const job = (name: string, at: string, status: any) => ({ metadata: { creationTimestamp: at, annotations: { [SNAPSHOT_DELETE_NAMES]: name } }, status });

    expect(snapshotDeletes([
      job('on-demand-a', '2026-12-01T10:00:00Z', { failed: 1 }),
      job('on-demand-b', '2026-12-01T10:01:00Z', {}),
      job('on-demand-a', '2026-12-01T10:02:00Z', { succeeded: 1 }),
    ])).toStrictEqual({ 'on-demand-a': 'done', 'on-demand-b': 'running' });
    expect(snapshotDeletes(null)).toStrictEqual({});
  });
});

// 0.7.8 (C3): replace a control plane machine by hand only while etcd keeps its quorum (J-MANAGE-02).
describe('controlPlaneReplaceGuard', () => {
  const cp = (name: string, extra: any = {}) => ({
    metadata: {
      name, labels: { 'cluster.x-k8s.io/control-plane': '' }, ...(extra.deleting ? { deletionTimestamp: '2026-12-07T05:00:00Z' } : {})
    },
    status: { phase: extra.phase || 'Running', conditions: [{ type: 'NodeHealthy', status: extra.unhealthy ? 'False' : 'True' }] },
  });
  const worker = { metadata: { name: 'w1', labels: { 'cluster.x-k8s.io/deployment-name': 'md-0' } }, status: { phase: 'Running' } };
  const rcp = (replicas = 3, ready = 3) => ({
    spec:   { replicas },
    status: {
      replicas, readyReplicas: ready, upToDateReplicas: replicas
    }
  });

  it('allows the replace of one of three healthy control plane machines', () => {
    expect(controlPlaneReplaceGuard([cp('a'), cp('b'), cp('c'), worker], rcp(), 'a')).toStrictEqual({
      allowed: true, reason: '', params: { others: 2 }
    });
  });

  it('allows the replace of the machine that is itself unhealthy: that is what a replace is for', () => {
    expect(controlPlaneReplaceGuard([cp('a', { unhealthy: true }), cp('b'), cp('c')], rcp(3, 2), 'a').allowed).toBe(true);
    expect(controlPlaneReplaceGuard([cp('a', { phase: 'Failed' }), cp('b'), cp('c')], rcp(3, 2), 'a').allowed).toBe(true);
  });

  it('refuses while another control plane machine is not healthy or is being deleted: etcd would lose its quorum', () => {
    expect(controlPlaneReplaceGuard([cp('a'), cp('b', { unhealthy: true }), cp('c')], rcp(3, 2), 'a')).toMatchObject({
      allowed: false, reason: 'othersNotHealthy', params: { machines: 'b' }
    });
    expect(controlPlaneReplaceGuard([cp('a'), cp('b', { phase: 'Provisioning' }), cp('c')], rcp(), 'a').reason).toBe('othersNotHealthy');
    expect(controlPlaneReplaceGuard([cp('a'), cp('b', { deleting: true }), cp('c')], rcp(), 'a').reason).toBe('othersNotHealthy');
  });

  it('refuses with one or two control plane machines: the delete would take the API away', () => {
    expect(controlPlaneReplaceGuard([cp('a'), worker], rcp(1, 1), 'a')).toMatchObject({
      allowed: false, reason: 'tooFew', params: { count: 1 }
    });
    expect(controlPlaneReplaceGuard([cp('a'), cp('b')], rcp(2, 2), 'a').reason).toBe('tooFew');
  });

  it('refuses while the control plane is being scaled or rolled, for a machine that is going, and for one that is gone', () => {
    expect(controlPlaneReplaceGuard([cp('a'), cp('b'), cp('c')], rcp(5, 3), 'a').reason).toBe('rolloutRunning');
    expect(controlPlaneReplaceGuard([cp('a'), cp('b'), cp('c')], {
      spec:   { replicas: 3 },
      status: {
        replicas: 3, readyReplicas: 3, upToDateReplicas: 2
      }
    }, 'a').reason).toBe('rolloutRunning');
    expect(controlPlaneReplaceGuard([cp('a', { deleting: true }), cp('b'), cp('c')], rcp(), 'a').reason).toBe('deleting');
    expect(controlPlaneReplaceGuard([cp('a'), cp('b'), cp('c')], rcp(), 'w1').reason).toBe('notFound');
    expect(controlPlaneReplaceGuard(null, rcp(), 'a').reason).toBe('notFound');
  });
});
