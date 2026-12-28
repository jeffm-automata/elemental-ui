<script>
import Loading from '@shell/components/Loading';
import { Banner } from '@components/Banner';
import { MANAGEMENT, NAMESPACE } from '@shell/config/types';
import {
  API, READ_API, CLUSTER_NAME_LABEL, RELEASE_ANNOTATION, collectionPath, objectPath, rightText
} from '../lib/objects';
import { steveCollectionPath, steveItems } from '../lib/steve';
import { clusterState, poolRows } from '../lib/status';
import {
  RELEASE_API, appliedVersion, manifestRef, parseManifestRef, refusalReason, runningKubernetes
} from '../lib/release';
import { requestOptions } from '../lib/request';
import { errorText } from '../lib/harvester';
import { Elemental3HarvesterProvisioner } from '../provisioner';
import { IMPORTED_NS, importCandidate, importedRows, releaseApiAnswer } from '../lib/imported';
import { DETAIL_ROUTE, BLANK_CLUSTER } from '../product';
import { plainTextMixin } from '../lib/text';
import { CATALOG_PATH, catalogLabel, knownReleases } from '../lib/catalog';
import { classRefOf } from '../lib/topology';
import { rolloutRunning } from '../lib/restore';
import { releaseWrite } from '../lib/upgrade';
import {
  BATCH_ANNOTATION, BATCH_LEASE_ANNOTATION, DEFAULT_CONCURRENCY, FREE_LEASE, advance, annotationSwap, applyingRef, batchPreflight, catalogEntryFor,
  clearPatch, isActive, joinPatch, laterState, memberStatus, newBatch, newBatchId, ownIsNewer, ownWrite, parseRecord, recordText, releaseChoices,
  shownPhase, stopBatch, summaries, withOwnWrite
} from '../lib/batch';

const MGMT_API = '/k8s/clusters/local';
const OWNER_LABEL = 'cluster-api.cattle.io/capi-cluster-owner';
const OWNER_NS_LABEL = 'cluster-api.cattle.io/capi-cluster-owner-ns';
const REFRESH_MS = 15000;
// C56: a Rancher cluster whose Release API answered 404 (or could not be asked) is asked again after this long
const ABSENT_RECHECK_MS = 300000;

function httpStatus(e) {
  return e?._status || e?.status || e?.response?.status || 0;
}

// C63: the JSON patch's test failed, or the object changed in between: another page was first
function isConflict(e) {
  return [409, 422].includes(httpStatus(e)) || /test operation|testing value/i.test(errorText(e));
}

/**
 * Elemental 3 clusters the logged-in user can read on the management cluster: Cluster API clusters whose
 * control plane is an RKE2ControlPlane. A cluster is listed here from the moment its objects exist,
 * which is before Rancher shows it under Clusters (that needs the import by Rancher Turtles and
 * membership of the imported cluster). Read only.
 *
 * C56 (J-MIGRATE-05): also the clusters Rancher did not create and that were brought in with "Import Existing", when
 * the Elemental Lifecycle Manager's Release API answers in them through Rancher's cluster proxy (lib/imported.ts).
 */
export default {
  name: 'Elemental3ClusterList',

  // C60: texts as plain text; Vue escapes them once (lib/text.ts)
  mixins: [plainTextMixin],

  components: { Loading, Banner },

  async fetch() {
    try {
      this.mgmtClusters = await this.$store.dispatch('management/findAll', { type: MANAGEMENT.CLUSTER });
    } catch (e) {
      this.mgmtClusters = [];
    }
    await this.load();
  },

  data() {
    return {
      mgmtClusters: [],
      rows:         [],
      // Release the Lifecycle Manager reports as applied, per "namespace/name"; read from each workload cluster
      applied:      {},
      // C56: per Rancher cluster id, what its Release API answered ({ answer, release, at })
      probes:       {},
      imported:     [],
      scope:        '',
      error:        '',
      timer:        null,
      // C63 (J-UPGRADE-08): batch upgrade. The cluster's Release per "namespace/name" (null: none; missing: not read)
      releases:     {},
      selected:     {},
      batchOpen:    false,
      known:        [],
      knownFrom:    '',
      batchNodes:   {},
      batchTarget:  '',
      batchLimit:   DEFAULT_CONCURRENCY,
      batchOnFail:  'stop',
      batchChecks:  {},
      batchFor:     '',
      batchBusy:    false,
      batchError:   '',
      batchMoving:  false,
      // C70: the Releases of the selected clusters are being read for the form (the list had not read them yet)
      batchReading: false,
      // C70 (L73 obs. 1): this page's last write to each Cluster ("namespace/name"), shown until the list has caught up
      own:          {},
      // C72 (L75 obs. 2): batches whose Stop is being written ("id": true); their waiting members show "Stopping…" at once
      stopping:     {},
      // Who this page is for the lease on a batch's queue (lib/batch.ts)
      owner:        `page-${ Math.random().toString(36).slice(2, 10) }`,
    };
  },

  mounted() {
    this.timer = setInterval(() => this.load(), REFRESH_MS);
  },

  beforeUnmount() {
    clearInterval(this.timer);
  },

  computed: {
    /** Clusters made through Cluster API first, then the imported ones (C56) */
    allRows() {
      return [...this.rows, ...this.imported];
    },

    /** C63: rows that can be put into a batch: clusters made through Cluster API (the queue is recorded on their Cluster) */
    selectedRows() {
      return this.rows.filter((r) => this.selected[r.key]);
    },

    /** Members of the batches, with their Release, as the queue reads them */
    batchMembers() {
      return this.rows.filter((r) => r.batch).map((r) => ({
        key: r.key, record: r.batch, raw: r.batchRaw, release: this.releases[r.key], lease: r.batchLease
      }));
    },

    batchSummaries() {
      return summaries(this.batchMembers, Date.now());
    },

    /** Releases valid for every selected cluster, and why the others are not (lib/batch.ts releaseChoices) */
    choices() {
      return releaseChoices(this.selectedRows.map((r) => ({
        key: r.key, name: r.name, current: r.current, kubernetes: r.lowestKubernetes, applying: applyingRef(this.releases[r.key])
      })), this.known);
    },

    choiceOptions() {
      return this.choices.offered.map((o) => ({
        value: manifestRef(o),
        label: o.source === 'catalog' ? catalogLabel(o, o.registry, { stale: this.t('elemental3.release.stale'), source: (name) => this.t('elemental3.release.fromSource', { source: name }) }) : o.version,
      }));
    },

    notForAllText() {
      return this.choices.notForAll.map((n) => this.t('elemental3.batch.notForAll', {
        version: n.version,
        count:   n.validFor,
        why:     n.excludedBy.map((x) => this.t('elemental3.batch.excludedBy', { name: x.name, why: this.t(`elemental3.release.blocked.${ x.blocked }`) })).join('; ')
      }));
    },

    batchTargetRef() {
      return parseManifestRef(this.batchTarget);
    },

    /** The selected clusters that passed their checks, in the order of the list */
    batchReady() {
      return this.selectedRows.filter((r) => this.batchChecks[r.key]?.passed);
    },

    canStartBatch() {
      return !!this.batchTargetRef && this.batchFor === this.batchTarget && this.batchReady.length > 0 && !this.batchBusy && !this.batchReading;
    },

    createRoute() {
      return {
        name:   'c-cluster-product-resource-create',
        params: {
          cluster: BLANK_CLUSTER, product: 'manager', resource: 'provisioning.cattle.io.cluster'
        },
        query: { type: Elemental3HarvesterProvisioner.ID, rkeType: 'rke2' },
      };
    },
  },

  watch: {
    // C63: the pre-flight of the selected clusters is made again for each release chosen
    batchTarget() {
      this.checkBatch();
    },
  },

  methods: {
    get(path) {
      return this.$store.dispatch('management/request', requestOptions('get', `${ MGMT_API }${ path }`));
    },

    async listAll(api, namespaces) {
      // All namespaces when the user may; otherwise every namespace the user can see, one by one
      if (!namespaces) {
        const prefix = `/apis/${ api.group }/${ api.version }/${ api.resource }`;

        return (await this.get(prefix))?.items || [];
      }
      const results = await Promise.allSettled(namespaces.map((ns) => this.get(collectionPath(api, ns))));

      return results.flatMap((r) => (r.status === 'fulfilled' ? r.value?.items || [] : []));
    },

    /**
     * C58: the objects of a Cluster API kind through Rancher's own API (Steve) on the management cluster. It lists every
     * namespace the user may list the kind in, in one request, and leaves the others out without a refusal.
     * null when Rancher does not answer for the kind: the caller lists as before.
     */
    async listSteve(api) {
      try {
        const answer = await this.$store.dispatch('management/request', requestOptions('get', steveCollectionPath(api)));

        return steveItems(answer);
      } catch (e) {
        return null;
      }
    },

    async load() {
      let namespaces = null;
      let clusters;

      // C58 (L51 E2): Rancher's own API lists the clusters in every namespace the user may list them in, in one
      // request and without a refusal for the others. Asking each visible namespace sent one refused request for
      // every namespace without that right (Rancher's project namespaces of an imported cluster, fleet-default).
      const steve = await this.listSteve(API.cluster);

      if (steve) {
        // The other kinds are read in the namespaces of these clusters only: none of them is shown without its cluster.
        clusters = steve;
        namespaces = [];
        this.scope = '';
      } else {
        try {
          clusters = await this.listAll(API.cluster, null);
          this.scope = '';
        } catch (e) {
          if (httpStatus(e) !== 403) {
            this.error = errorText(e);

            return;
          }
          let all = [];

          try {
            all = await this.$store.dispatch('management/findAll', { type: NAMESPACE });
          } catch (e2) {}
          namespaces = (all || []).map((n) => n.metadata?.name).filter((n) => !!n);
          clusters = await this.listAll(API.cluster, namespaces);
          this.scope = this.t('elemental3.list.scope', { right: rightText(API.cluster, 'list'), count: namespaces.length });
        }
      }
      this.error = '';
      clusters = clusters.filter((c) => c.spec?.controlPlaneRef?.kind === API.controlPlane.kind);

      const scopeNs = namespaces ? [...new Set(clusters.map((c) => c.metadata.namespace))] : null;
      const [cps, mds, infras, machines] = await Promise.all([
        this.listAll(API.controlPlane, scopeNs).catch(() => []),
        this.listAll(API.md, scopeNs).catch(() => []),
        this.listAll(API.infraCluster, scopeNs).catch(() => []),
        // What the nodes run (Cluster API copies it into the Machine status). Not listable for every user.
        this.listAll(READ_API.machine, scopeNs || [...new Set(clusters.map((c) => c.metadata.namespace))]).catch(() => []),
      ]);
      const same = (o, ns, name) => o.metadata?.namespace === ns && o.metadata?.name === name;

      // C70: laid over here, after the reads above, so that a write made while they ran is not undone
      clusters = this.withOwnWrites(clusters);
      this.rows = clusters.map((c) => {
        const ns = c.metadata.namespace;
        const name = c.metadata.name;
        const objects = {
          cluster:            c,
          controlPlane:       cps.find((o) => same(o, ns, c.spec?.controlPlaneRef?.name)),
          infra:              infras.find((o) => same(o, ns, c.spec?.infrastructureRef?.name)),
          machineDeployments: mds.filter((o) => o.metadata?.namespace === ns && (o.spec?.clusterName === name || o.metadata?.labels?.[CLUSTER_NAME_LABEL] === name)),
          rancherCluster:     (this.mgmtClusters || []).find((m) => m.metadata?.labels?.[OWNER_LABEL] === name && m.metadata?.labels?.[OWNER_NS_LABEL] === ns) || null,
        };
        const pools = poolRows(objects);
        const cp = pools.find((p) => p.role === 'controlPlane');
        const kubelets = machines.filter((m) => m.metadata?.namespace === ns && m.metadata?.labels?.[CLUSTER_NAME_LABEL] === name).map((m) => m.status?.nodeInfo?.kubeletVersion || '');
        const running = runningKubernetes(kubelets);
        const created = parseManifestRef(c.metadata?.annotations?.[RELEASE_ANNOTATION] || '')?.version || '';
        const workers = pools.filter((p) => p.role === 'worker').reduce((acc, p) => ({ ready: acc.ready + p.ready, desired: acc.desired + p.desired }), { ready: 0, desired: 0 });

        return {
          key:          `${ ns }/${ name }`,
          name,
          namespace:    ns,
          state:        clusterState(objects),
          controlPlane: cp ? `${ cp.ready }/${ cp.desired }` : '',
          workers:      `${ workers.ready }/${ workers.desired }`,
          // What runs: the nodes' versions and the release the Lifecycle Manager applied. The Cluster API
          // version and the release annotation only say what the cluster was created with.
          version:      running.length ? running.map((r) => r.version).join(', ') : (cp?.version || ''),
          release:      this.applied[`${ ns }/${ name }`] || created,
          rancher:      objects.rancherCluster?.id || '',
          rancherReady: (objects.rancherCluster?.status?.conditions || []).some((x) => x.type === 'Ready' && x.status === 'True'),
          created:      c.metadata?.creationTimestamp || '',
          route:        {
            name:   DETAIL_ROUTE,
            params: {
              cluster: BLANK_CLUSTER, namespace: ns, id: name
            }
          },
          // C63: for the batch upgrade
          ...this.batchFields(c, objects, running, created),
        };
      }).sort((a, b) => a.key.localeCompare(b.key)).map((r) => ({ ...r, current: this.currentOf(r) }));
      this.loadApplied();
      this.loadImported();
    },

    /**
     * C56: Rancher clusters without Cluster API objects (imported with "Import Existing") are asked for the Lifecycle
     * Manager's Release collection through Rancher's proxy; those that answer are listed as imported Elemental 3
     * clusters. GET only. A cluster that answered 404 is asked again only every five minutes.
     */
    async loadImported() {
      const now = Date.now();
      const due = (this.mgmtClusters || []).filter((m) => importCandidate(m) && (m.status?.conditions || []).some((x) => x.type === 'Ready' && x.status === 'True'))
        .filter((m) => this.probes[m.id]?.answer === 'elemental3' || now - (this.probes[m.id]?.at || 0) > ABSENT_RECHECK_MS);
      const probes = { ...this.probes };

      await Promise.allSettled(due.map(async(m) => {
        try {
          const list = await this.$store.dispatch('management/request', requestOptions('get', `/k8s/clusters/${ m.id }/apis/${ RELEASE_API.group }/${ RELEASE_API.version }/${ RELEASE_API.resource }`));

          probes[m.id] = {
            answer: releaseApiAnswer(200, list), release: (list?.items || [])[0] || null, at: now
          };
        } catch (e) {
          // A cluster that answered before and does not now (a restart during an upgrade) stays listed
          const before = this.probes[m.id];

          probes[m.id] = before?.answer === 'elemental3' && httpStatus(e) !== 404 ? before : {
            answer: releaseApiAnswer(httpStatus(e)), release: null, at: now
          };
        }
      }));
      this.probes = probes;
      this.imported = importedRows(this.mgmtClusters, probes).map((r) => ({
        key:          r.key,
        name:         r.name,
        namespace:    this.t('elemental3.imported.listNamespace'),
        state:        r.state,
        imported:     true,
        controlPlane: '',
        workers:      '',
        version:      r.version,
        release:      r.release,
        rancher:      r.id,
        rancherReady: r.state === 'ready',
        created:      '',
        route:        {
          name:   DETAIL_ROUTE,
          params: {
            cluster: BLANK_CLUSTER, namespace: IMPORTED_NS, id: r.id
          }
        },
      }));
    },

    /**
     * C70 (L73 obs. 1): Rancher's list can answer with a Cluster as it was before this page's own write for some seconds.
     * Where this page wrote later than the list read, its write is shown (lib/batch.ts ownIsNewer); once the list has
     * caught up, or another page wrote after it, the list is shown again.
     */
    withOwnWrites(clusters) {
      const now = Date.now();
      const own = {};
      const out = clusters.map((c) => {
        const key = `${ c.metadata?.namespace }/${ c.metadata?.name }`;
        const mine = this.own[key];

        if (ownIsNewer(c, mine, now)) {
          own[key] = mine;

          return withOwnWrite(c, mine);
        }

        return c;
      });

      this.own = own;

      return out;
    },

    /** C70: after a write of this page to a Cluster, the row shows the written state at once (no wait for the list) */
    remember(key, answer, fallback) {
      const mine = ownWrite(answer, fallback, Date.now());

      this.own = { ...this.own, [key]: mine };
      this.rows = this.rows.map((r) => (r.key === key ? {
        ...r, batch: parseRecord(mine.batch || ''), batchRaw: mine.batch || '', batchLease: mine.lease
      } : r));
    },

    /** The applied release of every cluster that is reachable through Rancher; the next refresh shows it. */
    async loadApplied() {
      const found = {};
      const releases = {};

      await Promise.allSettled(this.rows.filter((r) => r.rancher && r.rancherReady).map(async(r) => {
        const release = await this.readRelease(r);
        const v = appliedVersion(release);

        releases[r.key] = release;
        if (v) {
          found[r.key] = v;
        }
      }));
      const changed = JSON.stringify(found) !== JSON.stringify(this.applied);

      this.applied = found;
      this.releases = releases;
      if (changed) {
        this.rows = this.rows.map((r) => (found[r.key] ? { ...r, release: found[r.key] } : r));
      }
      this.rows = this.rows.map((r) => ({ ...r, current: this.currentOf(r) }));
      await this.moveBatches();
    },

    // ---- C63 (J-UPGRADE-08): upgrade many clusters in one action (lib/batch.ts) ----

    /** The Release of a cluster through Rancher's proxy; null when it has none. Rejects when it cannot be read. */
    async readRelease(r) {
      const list = await this.$store.dispatch('management/request', requestOptions('get', `/k8s/clusters/${ r.rancher }/apis/${ RELEASE_API.group }/${ RELEASE_API.version }/${ RELEASE_API.resource }`));

      return (list?.items || [])[0] || null;
    },

    batchFields(c, objects, running, created) {
      const raw = c.metadata?.annotations?.[BATCH_ANNOTATION] || '';
      const classMade = !!classRefOf(c);

      return {
        batch:            parseRecord(raw),
        batchRaw:         raw,
        batchLease:       c.metadata?.annotations?.[BATCH_LEASE_ANNOTATION],
        classMade,
        // A cluster made from a template is not upgraded in place while Cluster API replaces machines (as on its page)
        rollingOut:       classMade ? rolloutRunning(objects.controlPlane, objects.machineDeployments, null) : '',
        createdRef:       parseManifestRef(c.metadata?.annotations?.[RELEASE_ANNOTATION] || ''),
        createdVersion:   created,
        lowestKubernetes: running.length ? running[running.length - 1].version : '',
      };
    },

    /** What the cluster runs, as on its page: the applied release, else what it was created from */
    currentOf(r) {
      const rel = this.releases[r.key];
      const applied = appliedVersion(rel);

      return applied && rel?.spec?.registry ? { registry: rel.spec.registry, version: applied } : (r.createdRef || null);
    },

    toggle(r) {
      this.selected = { ...this.selected, [r.key]: !this.selected[r.key] };
    },

    /** Opens the batch form: the release catalog (as the cluster page reads it) and the nodes of each selected cluster */
    async openBatch() {
      this.batchOpen = true;
      this.batchError = '';
      this.batchTarget = '';
      this.batchChecks = {};
      this.batchFor = '';
      this.batchLimit = DEFAULT_CONCURRENCY;
      this.batchOnFail = 'stop';
      // L75: nothing is offered, and no "no release" text is shown, while the release catalog itself is read (the form
      // said "No release is valid ..." for about a second after it opened)
      this.batchReading = true;
      const res = await knownReleases(() => this.get(CATALOG_PATH), async() => this.rows.map((r) => r.current).filter((x) => !!x).map((x) => ({ ...x, source: 'cluster' })));

      this.known = res.known;
      this.knownFrom = res.from;
      const nodes = {};
      const reachable = this.selectedRows.filter((r) => r.rancher && r.rancherReady);

      // C70 (L73 obs. 2): a Release the list has not read yet is read now; until then nothing is offered as if the
      // cluster had none ("not read" is not "absent")
      this.batchReading = reachable.some((r) => this.releases[r.key] === undefined);
      await Promise.allSettled([
        ...reachable.map(async(r) => {
          try {
            nodes[r.key] = (await this.$store.dispatch('management/request', requestOptions('get', `/k8s/clusters/${ r.rancher }/api/v1/nodes`)))?.items || [];
          } catch (e) {
            nodes[r.key] = null;
          }
        }),
        ...reachable.filter((r) => this.releases[r.key] === undefined).map(async(r) => {
          const release = await this.readRelease(r);

          this.releases = { ...this.releases, [r.key]: release };
        }),
      ]);
      this.rows = this.rows.map((r) => ({ ...r, current: this.currentOf(r) }));
      this.batchNodes = nodes;
      this.batchReading = false;
    },

    closeBatch() {
      this.batchOpen = false;
    },

    /**
     * Pre-flight of every selected cluster for the chosen release, before anything is written: the cluster page's checks,
     * a server-side dry run of the very Release write, a dry run of the record on its Cluster, and the batch's own checks.
     */
    async checkBatch() {
      const key = this.batchTarget;
      const target = this.batchTargetRef;

      this.batchChecks = {};
      this.batchFor = '';
      if (!target) {
        return;
      }
      const checks = {};

      await Promise.allSettled(this.selectedRows.map(async(r) => {
        const reachable = !!(r.rancher && r.rancherReady);
        let release = this.releases[r.key];
        let releaseRead = true;
        let dryRunError;
        let canRecord;

        // C70 (L73 obs. 2): a Release not read yet is read before the checks; if it cannot be read, the cluster is left
        // out for that reason and no dry run is sent (a create would be refused when the cluster has a Release)
        if (reachable && release === undefined) {
          try {
            release = await this.readRelease(r);
            this.releases = { ...this.releases, [r.key]: release };
          } catch (e) {
            releaseRead = false;
          }
        }
        if (reachable && releaseRead) {
          try {
            const w = releaseWrite({
              clusterName: r.name, target, existing: release, classMade: r.classMade, dryRun: true
            });

            await this.$store.dispatch('management/request', requestOptions(w.method, `/k8s/clusters/${ r.rancher }${ w.path }`, w.body, w.contentType));
            dryRunError = '';
          } catch (e) {
            dryRunError = refusalReason(errorText(e));
          }
        }
        try {
          const [{ record }] = newBatch([r.key], target, 1, 'stop', Date.now(), 'dry-run');

          await this.$store.dispatch('management/request', requestOptions('patch', `${ MGMT_API }${ objectPath(API.cluster, r.namespace, r.name) }?dryRun=All`, joinPatch(record), 'application/merge-patch+json'));
          canRecord = true;
        } catch (e) {
          canRecord = httpStatus(e) === 403 ? false : undefined;
        }
        const other = isActive(r.batch) ? r.batch.id : '';

        checks[r.key] = batchPreflight({
          key:            r.key,
          reachable,
          nodes:          reachable ? (this.batchNodes[r.key] === undefined ? null : this.batchNodes[r.key]) : null,
          release:        release === undefined ? null : release,
          target,
          dryRunError,
          createdVersion: r.createdVersion,
          catalogEntry:   catalogEntryFor(this.known, this.knownFrom === 'catalog', target),
          otherBatch:     other,
          rollingOut:     r.rollingOut,
          canRecord,
          releaseRead,
        });
      }));
      if (key === this.batchTarget) {
        this.batchChecks = checks;
        this.batchFor = key;
      }
    },

    checkText(c) {
      const v = c.passed === true ? 'ok' : (c.passed === false ? 'failed' : 'unknown');

      return this.t(`elemental3.preflight.${ c.key }.${ v }`, c.params);
    },

    batchCheckText(c) {
      const v = c.passed === true ? 'ok' : (c.passed === false ? 'failed' : 'unknown');

      return this.t(`elemental3.batch.check.${ c.key }.${ v }`, c.params);
    },

    /** The one action: the queue is recorded on each Cluster that passed its checks; the page then starts the first ones */
    async startBatch() {
      if (!this.canStartBatch) {
        return;
      }
      this.batchBusy = true;
      this.batchError = '';
      const rows = this.batchReady;
      const id = newBatchId(Date.now());
      const failed = [];

      for (const { key, record } of newBatch(rows.map((r) => r.key), this.batchTargetRef, this.batchLimit, this.batchOnFail, Date.now(), id)) {
        const r = rows.find((x) => x.key === key);

        try {
          await this.get(objectPath(API.cluster, r.namespace, r.name)); // still there
          const answer = await this.$store.dispatch('management/request', requestOptions('patch', `${ MGMT_API }${ objectPath(API.cluster, r.namespace, r.name) }`, joinPatch(record), 'application/merge-patch+json'));

          this.remember(key, answer, { batch: recordText(record), lease: FREE_LEASE });
        } catch (e) {
          failed.push(`${ r.name }: ${ errorText(e) }`);
        }
      }
      if (failed.length) {
        this.batchError = this.t('elemental3.batch.joinFailed', { clusters: failed.join('; ') });
      }
      this.batchBusy = false;
      this.batchOpen = false;
      this.selected = {};
      await this.load();
    },

    /** Reads and writes of one batch's queue for lib/batch.ts, through Rancher */
    batchIO(id) {
      const rowOf = (key) => this.rows.find((r) => r.key === key);
      const swap = async(key, annotation, raw, next) => {
        const r = rowOf(key);

        try {
          const answer = await this.$store.dispatch('management/request', requestOptions('patch', `${ MGMT_API }${ objectPath(API.cluster, r.namespace, r.name) }`, annotationSwap(annotation, raw, next), 'application/json-patch+json'));
          const row = rowOf(key) || r;

          this.remember(key, answer, annotation === BATCH_ANNOTATION ? { batch: next, lease: row.batchLease } : { batch: row.batchRaw || undefined, lease: next });

          return true;
        } catch (e) {
          if (isConflict(e)) {
            return false;
          }
          throw e;
        }
      };

      return {
        owner: this.owner,
        now:   () => Date.now(),
        read:  async(opts = {}) => {
          const members = this.rows.filter((r) => r.batch?.id === id);
          const withReleases = opts.releases !== false;
          const out = await Promise.all(members.map(async(r) => {
            let c;

            try {
              c = await this.get(objectPath(API.cluster, r.namespace, r.name));
            } catch (e) {
              return null; // gone, or not readable: not a member this page can move
            }
            const raw = c?.metadata?.annotations?.[BATCH_ANNOTATION] || '';
            const record = parseRecord(raw);

            if (!record || record.id !== id) {
              return null;
            }
            let release;

            if (withReleases && r.rancher && r.rancherReady) {
              try {
                release = await this.readRelease(r);
              } catch (e) {
                release = undefined;
              }
            }

            return {
              key: r.key, record, raw, release, lease: c.metadata?.annotations?.[BATCH_LEASE_ANNOTATION]
            };
          }));

          return out.filter((m) => !!m);
        },
        swapRecord: (key, raw, next) => swap(key, BATCH_ANNOTATION, raw, recordText(next)),
        swapLease:  (key, raw, next) => swap(key, BATCH_LEASE_ANNOTATION, raw, next),
        // The same write as the Upgrade button of the cluster page (lib/upgrade.ts)
        start:      async(key, target) => {
          const r = rowOf(key);

          if (!r?.rancher) {
            throw new Error(this.t('elemental3.batch.notReachable'));
          }
          let w;

          try {
            w = releaseWrite({
              clusterName: r.name, target, existing: await this.readRelease(r), classMade: r.classMade
            });
            await this.$store.dispatch('management/request', requestOptions(w.method, `/k8s/clusters/${ r.rancher }${ w.path }`, w.body, w.contentType));
          } catch (e) {
            throw new Error(refusalReason(errorText(e)));
          }
        },
      };
    },

    /** One step of every batch that still has members waiting or upgrading; at each refresh of the list */
    async moveBatches() {
      if (this.batchMoving) {
        return;
      }
      const active = [...new Set(this.rows.filter((r) => isActive(r.batch)).map((r) => r.batch.id))];

      if (!active.length) {
        return;
      }
      this.batchMoving = true;
      try {
        for (const id of active) {
          await advance(this.batchIO(id));
        }
      } catch (e) {
        this.batchError = this.t('elemental3.batch.stepFailed', { error: errorText(e) });
      }
      this.batchMoving = false;
    },

    /**
     * C72 (L75 obs. 2): the waiting members show "Stopping…" from the click until the stop is written or has failed.
     * Each member that is written shows "Not started" at once (remember, C70). When Stop fails, the flag goes and the
     * row shows what was read before, with the error above the list.
     */
    async stop(id) {
      if (this.stopping[id]) {
        return;
      }
      this.stopping = { ...this.stopping, [id]: true };
      this.batchError = '';
      try {
        await stopBatch(this.batchIO(id));
      } catch (e) {
        this.batchError = this.t('elemental3.batch.stepFailed', { error: errorText(e) });
      }
      const rest = { ...this.stopping };

      delete rest[id];
      this.stopping = rest;
      await this.load();
    },

    /** Removes a finished batch's annotations from its members */
    async clear(id) {
      for (const r of this.rows.filter((x) => x.batch?.id === id)) {
        try {
          const answer = await this.$store.dispatch('management/request', requestOptions('patch', `${ MGMT_API }${ objectPath(API.cluster, r.namespace, r.name) }`, clearPatch(), 'application/merge-patch+json'));

          this.remember(r.key, answer, {});
        } catch (e) {
          this.batchError = this.t('elemental3.batch.stepFailed', { error: errorText(e) });
        }
      }
      await this.load();
    },

    /** The batch column of a row: phase, and the reason when it failed or was stopped */
    batchCell(r) {
      if (!r.batch) {
        return '';
      }
      const st = memberStatus({
        key: r.key, record: r.batch, raw: r.batchRaw, release: this.releases[r.key]
      }, Date.now());
      const version = parseManifestRef(r.batch.target)?.version || '';
      const phase = this.t(`elemental3.batch.phase.${ shownPhase(st, !!this.stopping[r.batch.id]) }`, { version });
      const reason = st.reason && st.reason !== 'preflight' ? this.t(`elemental3.batch.reason.${ st.reason }`, { detail: st.detail }) : (st.detail || '');
      const later = laterState({
        key: r.key, record: r.batch, raw: r.batchRaw, release: this.releases[r.key]
      });
      const text = reason ? `${ phase }: ${ reason }` : phase;

      return later ? `${ text } ${ this.t(`elemental3.batch.later.${ later }`, { version }) }` : text;
    },

    summaryText(s) {
      return this.t('elemental3.batch.summary', {
        id:        s.id,
        version:   parseManifestRef(s.target)?.version || s.target,
        limit:     s.limit,
        onFailure: this.t(`elemental3.batch.onFailure.${ s.onFailure }`),
        applied:   s.counts.applied,
        upgrading: s.counts.starting + s.counts.running + s.counts.retrying + s.counts.held + s.counts.unknown,
        queued:    s.counts.queued,
        failed:    s.counts.failed,
        stopped:   s.counts.stopped,
        total:     s.total,
        visible:   s.visible,
      });
    },

    stateColor(state) {
      return {
        ready: 'bg-success', provisioning: 'bg-info', error: 'bg-error', deleting: 'bg-warning', unreachable: 'bg-warning'
      }[state] || 'bg-darker';
    },
  },
};
</script>

<template>
  <Loading v-if="$fetchState.pending" />
  <div
    v-else
    class="elemental3-list"
    data-testid="elemental3-list"
  >
    <header class="e3-header">
      <div>
        <h1 class="mb-5">
          {{ t('elemental3.nav') }}
        </h1>
        <p class="text-muted">
          {{ t('elemental3.list.description', {}, true) }}
        </p>
      </div>
      <div class="e3-actions">
        <button
          type="button"
          class="btn role-secondary mr-10"
          data-testid="elemental3-batch-open"
          :disabled="!selectedRows.length || batchOpen"
          @click="openBatch"
        >
          {{ t('elemental3.batch.open', { count: selectedRows.length }) }}
        </button>
        <router-link
          :to="createRoute"
          class="btn role-primary"
          data-testid="elemental3-list-create"
        >
          {{ t('elemental3.list.create') }}
        </router-link>
      </div>
    </header>
    <Banner
      v-if="error"
      color="error"
      :label="error"
    />
    <Banner
      v-if="scope"
      color="info"
      data-testid="elemental3-list-scope"
      :label="scope"
    />
    <Banner
      v-if="batchError"
      color="error"
      data-testid="elemental3-batch-error"
      :label="batchError"
    />
    <div
      v-for="b in batchSummaries"
      :key="b.id"
      class="e3-batch-summary mb-10"
      :data-testid="`elemental3-batch-${ b.id }`"
      :data-done="b.done ? 'true' : 'false'"
    >
      <p>
        {{ summaryText(b) }}
      </p>
      <p
        v-if="b.stoppedBy"
        :data-testid="`elemental3-batch-stopped-${ b.id }`"
      >
        {{ t(b.stoppedBy === 'byUser' ? 'elemental3.batch.stoppedByUser' : 'elemental3.batch.stoppedByFailure', { clusters: b.failedKeys.join(', ') }) }}
      </p>
      <p
        v-if="!b.done"
        class="text-muted"
      >
        {{ t('elemental3.batch.limitNote') }}
      </p>
      <button
        v-if="!b.done"
        type="button"
        class="btn role-secondary btn-sm"
        :data-testid="`elemental3-batch-stop-${ b.id }`"
        :disabled="!!stopping[b.id]"
        @click="stop(b.id)"
      >
        {{ t(stopping[b.id] ? 'elemental3.batch.stopping' : 'elemental3.batch.stop') }}
      </button>
      <button
        v-else
        type="button"
        class="btn role-secondary btn-sm"
        :data-testid="`elemental3-batch-clear-${ b.id }`"
        @click="clear(b.id)"
      >
        {{ t('elemental3.batch.clear') }}
      </button>
    </div>
    <section
      v-if="batchOpen"
      class="e3-batch-form mb-20"
      data-testid="elemental3-batch-form"
    >
      <h3>{{ t('elemental3.batch.title', { count: selectedRows.length }) }}</h3>
      <p class="text-muted">
        {{ t('elemental3.batch.description') }}
      </p>
      <div class="e3-batch-fields">
        <label>
          {{ t('elemental3.batch.target') }}
          <select
            v-model="batchTarget"
            :disabled="batchReading"
            data-testid="elemental3-batch-target"
          >
            <option value="">
              {{ t('elemental3.batch.choose') }}
            </option>
            <option
              v-for="o in choiceOptions"
              :key="o.value"
              :value="o.value"
            >
              {{ o.label }}
            </option>
          </select>
        </label>
        <label>
          {{ t('elemental3.batch.concurrency') }}
          <input
            v-model.number="batchLimit"
            type="number"
            min="1"
            :max="selectedRows.length"
            data-testid="elemental3-batch-limit"
          >
        </label>
        <label>
          {{ t('elemental3.batch.onFailureLabel') }}
          <select
            v-model="batchOnFail"
            data-testid="elemental3-batch-on-failure"
          >
            <option value="stop">{{ t('elemental3.batch.onFailure.stop') }}</option>
            <option value="continue">{{ t('elemental3.batch.onFailure.continue') }}</option>
          </select>
        </label>
      </div>
      <p
        v-if="batchReading"
        class="text-muted"
        data-testid="elemental3-batch-reading"
      >
        {{ t('elemental3.batch.reading') }}
      </p>
      <p
        v-else-if="!choiceOptions.length"
        data-testid="elemental3-batch-none"
      >
        {{ t(notForAllText.length ? 'elemental3.batch.noCommon' : 'elemental3.batch.noneValid') }}
      </p>
      <ul
        v-if="notForAllText.length && !batchReading"
        class="e3-batch-notforall"
        data-testid="elemental3-batch-not-for-all"
      >
        <li
          v-for="(line, i) in notForAllText"
          :key="i"
        >
          {{ line }}
        </li>
      </ul>
      <table
        v-if="batchTarget"
        class="e3-table mt-10"
        data-testid="elemental3-batch-preflight"
      >
        <thead>
          <tr>
            <th>{{ t('elemental3.fields.name') }}</th>
            <th>{{ t('elemental3.batch.result') }}</th>
            <th>{{ t('elemental3.batch.checks') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="r in selectedRows"
            :key="r.key"
            :data-testid="`elemental3-batch-preflight-${ r.name }`"
          >
            <td>{{ r.name }}</td>
            <td>
              <span v-if="batchFor !== batchTarget || !batchChecks[r.key]">{{ t('elemental3.batch.checking') }}</span>
              <span
                v-else
                :class="batchChecks[r.key].passed ? 'text-success' : 'text-error'"
                :data-passed="batchChecks[r.key].passed ? 'true' : 'false'"
              >{{ t(batchChecks[r.key].passed ? 'elemental3.batch.willStart' : 'elemental3.batch.excluded') }}</span>
            </td>
            <td>
              <ul
                v-if="batchFor === batchTarget && batchChecks[r.key]"
                class="e3-checks"
              >
                <li
                  v-for="c in batchChecks[r.key].batch.filter((x) => x.passed !== true)"
                  :key="c.key"
                  :class="c.passed === false ? 'text-error' : 'text-muted'"
                >
                  {{ batchCheckText(c) }}
                </li>
                <li
                  v-for="c in batchChecks[r.key].checks"
                  :key="c.key"
                  :class="c.passed === false ? 'text-error' : (c.passed === true ? '' : 'text-muted')"
                >
                  {{ checkText(c) }}
                </li>
              </ul>
            </td>
          </tr>
        </tbody>
      </table>
      <p
        v-if="batchTarget && batchFor === batchTarget"
        data-testid="elemental3-batch-plan"
      >
        {{ t('elemental3.batch.plan', { count: batchReady.length, total: selectedRows.length, limit: Math.min(Math.max(1, batchLimit || 1), Math.max(1, batchReady.length)) }) }}
      </p>
      <p class="text-muted">
        {{ t('elemental3.batch.limitNote') }}
      </p>
      <div class="mt-10">
        <button
          type="button"
          class="btn role-primary mr-10"
          data-testid="elemental3-batch-start"
          :disabled="!canStartBatch"
          @click="startBatch"
        >
          {{ t('elemental3.batch.start', { count: batchReady.length }) }}
        </button>
        <button
          type="button"
          class="btn role-secondary"
          data-testid="elemental3-batch-cancel"
          @click="closeBatch"
        >
          {{ t('elemental3.batch.cancel') }}
        </button>
      </div>
    </section>
    <table class="e3-table">
      <thead>
        <tr>
          <th>
            <span class="sr-only">{{ t('elemental3.batch.select') }}</span>
          </th>
          <th>{{ t('elemental3.list.state') }}</th>
          <th>{{ t('elemental3.fields.name') }}</th>
          <th>{{ t('elemental3.fields.namespace') }}</th>
          <th>{{ t('elemental3.list.release') }}</th>
          <th>{{ t('elemental3.fields.kubernetesVersion') }}</th>
          <th>{{ t('elemental3.sections.controlPlane') }}</th>
          <th>{{ t('elemental3.sections.workers') }}</th>
          <th>{{ t('elemental3.list.rancher') }}</th>
          <th>{{ t('elemental3.list.created') }}</th>
          <th>{{ t('elemental3.batch.column') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="r in allRows"
          :key="r.key"
          :data-testid="`elemental3-list-row-${ r.name }`"
        >
          <td>
            <input
              type="checkbox"
              :checked="!!selected[r.key]"
              :disabled="r.imported"
              :title="r.imported ? t('elemental3.batch.importedNot') : t('elemental3.batch.select')"
              :aria-label="t('elemental3.batch.selectCluster', { name: r.name })"
              :data-testid="`elemental3-batch-select-${ r.name }`"
              @change="toggle(r)"
            >
          </td>
          <td>
            <span
              class="badge-state"
              :class="stateColor(r.state)"
            >{{ t(`elemental3.state.${ r.state }`) }}</span>
          </td>
          <td>
            <router-link
              :to="r.route"
              :data-testid="`elemental3-list-link-${ r.name }`"
            >
              {{ r.name }}
            </router-link>
          </td>
          <td>{{ r.namespace }}</td>
          <td>{{ r.release }}</td>
          <td>{{ r.version }}</td>
          <td>{{ r.controlPlane }}</td>
          <td>{{ r.workers }}</td>
          <td>{{ r.rancher || t('elemental3.list.notVisible') }}</td>
          <td>{{ r.created }}</td>
          <td :data-testid="`elemental3-batch-cell-${ r.name }`">
            {{ batchCell(r) }}
          </td>
        </tr>
        <tr v-if="!allRows.length">
          <td
            colspan="11"
            data-testid="elemental3-list-empty"
          >
            {{ t('elemental3.list.empty') }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style lang="scss" scoped>
.elemental3-list {
  .e3-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 15px;
  }
  .e3-actions {
    display: flex;
    align-items: center;
  }
  .e3-batch-summary, .e3-batch-form {
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 10px 15px;
  }
  .e3-batch-fields {
    display: flex;
    flex-wrap: wrap;
    gap: 20px;
    label {
      display: flex;
      flex-direction: column;
    }
  }
  .e3-checks {
    margin: 0;
    padding-left: 16px;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
  }
  .badge-state {
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 12px;
  }
  .e3-table {
    width: 100%;
    border-collapse: collapse;

    th, td {
      text-align: left;
      padding: 8px;
      border-bottom: 1px solid var(--border);
    }
    th {
      color: var(--muted);
      font-weight: normal;
    }
  }
}
</style>
