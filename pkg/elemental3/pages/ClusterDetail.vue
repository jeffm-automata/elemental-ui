<script>
import Loading from '@shell/components/Loading';
import Tabbed from '@shell/components/Tabbed';
import Tab from '@shell/components/Tabbed/Tab';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import { Banner } from '@components/Banner';
import { MANAGEMENT } from '@shell/config/types';
import {
  API, READ_API, ACCESS_REVIEW_PATH, CLUSTER_NAME_LABEL, HARVESTER_CLUSTER_ANNOTATION, RELEASE_ANNOTATION,
  accessReview, collectionPath, objectPath, poolTemplatePatch, resizedMachineTemplate, rightText, templateSize, validSize
} from '../lib/objects';
import {
  clusterEvents, clusterState, conditionRows, currentPhase, isProvisioned, machineRows, poolRows, problems, progressPhases
} from '../lib/status';
import {
  DEFAULT_ROLLOUT, RELEASE_API, appliedVersion, buildRelease, catchUp, clusterPreflight, manifestRef, nodeFacts, offeredReleases, parseManifestRef, preflight, preflightPassed, releaseProgress,
  failedAttempts, failedAttemptsNote, trialFallbacks, fitRollout, giveUp, isMissingRight, isWebhookRefusal, refusalReason, retryPatch, rolloutOf, rolloutProblems, targetFor, upgradeFailure,
  pickedText, runningByPool, upgradePhases, upgradeReadiness, upgradeState, SUC_CHART_SETTING, SUC_NAME, SUC_NAMESPACE
} from '../lib/release';
import { IMAGE_RELEASE_ANNOTATION, NODE_IMAGE_TYPE, errorText, harvesterBase } from '../lib/harvester';
import { nodeImagePlan, nodeImagesOfRelease } from '../lib/nodeimage';
import {
  autoReplaceTopology, classRefOf, nodeImageBlocked, rebuildVersionGap, relabelTopology, releaseStrategy, replaceOrder, replacePlan, replacementProgress, resizeTopology,
  rotateTopology, scaleTopology, scheduleTopology, topologyPoolName
} from '../lib/topology';
import {
  credentialState, identityCleanup, makeIdentity, recordIdentityPatch, recordedIdentity, renewedIdentity, KUBECONFIG_COLLECTION
} from '../lib/credential';
import { deleteCalls, requestOptions } from '../lib/request';
import {
  CATALOG_PATH, catalogLabel, componentText, currentKubernetes, currentLineage, knownReleases, notOfferedGroups, pickedRelease, withdrawnReason
} from '../lib/catalog';
import {
  DEFAULT_UNHEALTHY_MINUTES, MHC_API, SNAPSHOT_FILES_PATH, SNAPSHOT_JOB_LABEL, SNAPSHOT_JOB_NAMESPACE, controlPlaneReplaceGuard,
  healthCheck, healthCheckFor, healthCheckSummary, lastRotation, oldestCertificates, parseLabels, poolBootstrapPatch, poolLabels,
  relabelledBootstrapTemplate, rotatePatches, rotationProgress, rotationStamp, sameLabels, schedulePatch, sizeText,
  invalidS3, s3Secret, sameS3, snapshotJob, snapshotJobState, snapshotRows, snapshotSchedule, validCron, validMinutes, validRetention,
  SNAPSHOT_DELETE_LABEL, onDemandSnapshots, pemCertificates, s3CaSecret, snapshotDeleteJob, snapshotDeletes, validSnapshotName
} from '../lib/manage';
import {
  CHART_REPORT_LCM, HELM_CHARTS_PATH, VALUES_CHECK_DELAY_MS, chartFailure, chartWaitWithoutReport, componentChange, componentConfigPatch, componentRows, componentsOnly, configureBlock, diffLines,
  NODE_TIMEOUT_LCM, lcmHasNodeTimeout, lcmReportsChartFailure, parseValues, sameValues, valuesApplyState, valuesText
} from '../lib/components';
import {
  REBUILD_PHASES, RESTORE_API, RESTORE_PHASES, SNAPSHOT_RECORD_ANNOTATION, confirmed, controlPlaneHealth, durationText, lastUpgradeTime, lostBlock, notPickedUp,
  parseSnapshotRecord, restoreBlock, restoreHidden, restoreRequest, restoreViews, rolloutRunning, rowBlock, runningRestore, secondsBetween, serversNotReady,
  snapshotRecordStale, snapshotRecordValue
} from '../lib/restore';
import {
  IMPORTED_NS, importedPageState, importedState, installedCandidates, sectionsFor
} from '../lib/imported';
import { LIST_ROUTE, BLANK_CLUSTER } from '../product';
import { plainTextMixin } from '../lib/text';
import { releaseCollection, releaseWrite } from '../lib/upgrade';

const MGMT_API = '/k8s/clusters/local';
const OWNER_LABEL = 'cluster-api.cattle.io/capi-cluster-owner';
const OWNER_NS_LABEL = 'cluster-api.cattle.io/capi-cluster-owner-ns';
const REFRESH_MS = 10000;

function httpStatus(e) {
  return e?._status || e?.status || e?.response?.status || 0;
}

/**
 * One Elemental 3 cluster: what is happening to it (progress after Create), its machine pools,
 * conditions, events, and its Elemental release with the upgrade.
 *
 * The page reads object status with the rights of the logged-in user and refreshes every ten seconds.
 * It writes only on a click, and only objects a user could apply with kubectl: the replica count of a
 * pool, the deletion of a worker Machine, new machine and bootstrap templates with the pool's reference
 * to them, the pool's MachineHealthCheck, the rotation request and the snapshot schedule on the pool
 * objects, the cluster's one Release (for an upgrade, and for the values of its charts), a Job that takes
 * or deletes a snapshot, the one EtcdRestore object that asks for a restore from a snapshot, and the deletion of the Cluster. Everything else is done by the controllers. Kubeconfig, members and projects are Rancher's own functions.
 *
 * One write happens without a click: the copy of the list of S3 snapshots in an annotation of the Cluster
 * object (lib/restore.ts, SNAPSHOT_RECORD_ANNOTATION), when the list the cluster reports differs from the copy.
 * It is what a rebuild after the loss of every control plane machine is chosen from, when the cluster itself
 * cannot be asked any more.
 */
export default {
  name: 'Elemental3ClusterDetail',

  // C60: texts as plain text; Vue escapes them once (lib/text.ts)
  mixins: [plainTextMixin],

  components: {
    Loading, Tabbed, Tab, LabeledSelect, Banner
  },

  async fetch() {
    try {
      this.mgmtClusters = await this.$store.dispatch('management/findAll', { type: MANAGEMENT.CLUSTER });
    } catch (e) {
      this.mgmtClusters = [];
    }
    await this.load();
    await this.loadRights();
    await this.loadKnownReleases();
  },

  data() {
    return {
      mgmtClusters:       [],
      // The provider's credential: null until read (lib/credential.ts)
      credential:         null,
      credentialFor:      '',
      credentialToken:    null,
      credentialNote:     '',
      cluster:            null,
      notFound:           false,
      loadError:          '',
      infra:              null,
      controlPlane:       null,
      machineDeployments: [],
      templates:          {},
      // RKE2ConfigTemplates of the namespace by name, and the MachineHealthChecks; null: not readable
      bootstrapTemplates: {},
      healthChecks:       null,
      machines:           null,
      events:             null,
      // Rights the user lacks, as { key: text } where text is the right as it has to be granted
      denied:             {},
      can:                {
        scaleWorkers: false, scaleControlPlane: false, deleteCluster: false, replaceMachine: false, resizeWorkers: false, healthCheck: false, relabelWorkers: false
      },
      // Minutes typed for the automatic replacement, per pool key
      replaceMinutes:  {},
      // Pool key whose node labels are being edited, and the text in the form
      relabeling:      '',
      labelsText:      '',
      // Certificate rotation waiting for confirmation, and its scope
      confirmRotate:   false,
      rotateScope:     'all',
      // etcd snapshots of the workload cluster; null: not read yet or not readable
      snapshots:       null,
      snapshotsError:  '',
      snapshotsRead:   0,
      snapshotJobs:    [],
      editingSchedule: false,
      scheduleTo:      {
        cron: '', retention: 0, s3: false, endpoint: '', bucket: '', folder: '', region: '', skipTlsVerify: false, accessKey: '', secretKey: '', caPem: '', removeCa: false
      },
      // Jobs of this page that delete a snapshot, and the row (node/name/location) whose deletion waits for confirmation
      snapshotDeleteJobs:    [],
      confirmSnapshotDelete: '',
      // EtcdRestore objects of the namespace (management cluster); null: not read yet or not readable
      restores:              null,
      // 'served' | 'absent' (the API answers 404: no restore controller) | 'denied' (403); undefined: not read yet
      restoreApi:            undefined,
      restoreReadError:      '',
      // true / false: the user may create restore objects here; null: could not be asked; undefined: not asked yet
      canRestore:            undefined,
      // Row (node/name/location) whose restore waits for confirmation, and the cluster name typed to confirm
      confirmRestore:        '',
      restoreTyped:          '',
      // Rebuild of a lost control plane: the snapshot name that waits for confirmation, and a name typed by hand
      confirmLost:           '',
      lostOther:             '',
      // true / false: the user may write the copy of the snapshot list on the Cluster object; undefined: not asked yet
      canRecord:             undefined,
      recordError:           '',
      // HelmChart objects of the workload cluster; null: not read yet or not readable
      helmCharts:            null,
      helmChartsError:       '',
      helmChartsRead:        0,
      // Chart whose values are being edited (typed into its row), the text, and the dry run of that text (C54: no
      // separate review step; the difference and the dry run's verdict show under the row while typing)
      valuesChart:           '',
      valuesText:            '',
      valuesDryRun:          '',
      valuesCheckedText:     null,
      valuesChecking:        false,
      valuesTimer:           null,
      valuesEffective:       false,
      // Pool key whose machine size is being edited, and the values in the form
      resizing:              '',
      resizeTo:              { cpu: 0, memory: 0 },
      // Workload cluster, through Rancher's cluster proxy
      nodes:                 null,
      release:               null,
      releaseError:          '',
      releaseDenied:         '',
      knownReleases:         [],
      /** Where the picker's list comes from: the release catalog, or what the page knew before it existed */
      releasesFrom:          'fallback',
      catalogState:          'absent',
      staleSources:          [],
      // What says whether Rancher's changes after the import are finished (lib/release.ts, upgradeReadiness)
      readinessFacts:        {
        wantedChart: undefined, app: undefined, deployment: undefined, plans: undefined
      },
      readinessRead:      0,
      // true / false: the workload cluster serves the Release API or answers 404; undefined: not known
      releaseApi:         undefined,
      targetKey:          '',
      // How nodes are taken out of service for the upgrade (J-UPGRADE-04); filled from the cluster's Release when it has one
      rollout:            { ...DEFAULT_ROLLOUT },
      rolloutFrom:        '',
      rolloutLowered:     [],
      giveUpAsk:          false,
      // Disk images of the cluster's Harvester (for the node image of the applied release); null: not read or not readable
      harvesterImages:    null,
      // Upgrade by replacing every machine instead of in place (clusters made from a template only)
      replaceMachines:    false,
      harvesterImagesFor: '',
      nodeImageDone:      '',
      showRollout:        false,
      dryRunError:        undefined,
      dryRunFor:          '',
      busy:               '',
      actionError:        '',
      confirmDelete:      false,
      // The identity of a cluster whose delete was sent from this page: deleted when the cluster is gone (lib/credential.ts, identityCleanup)
      identityPending:    null,
      identityNote:       '',
      identityColor:      'info',
      // Pool key of the scale-down waiting for confirmation
      confirmScaleDown:   '',
      // Name of the machine whose replacement waits for confirmation
      confirmReplace:     '',
      timer:              null,
      lastRefresh:        '',
      // When the workload cluster last answered
      lastWorkloadRead:   '',
    };
  },

  mounted() {
    let n = 0;

    // Rights can arrive after the page was opened (the owner's rights follow the import): while one is
    // missing they are asked again once a minute
    this.timer = setInterval(() => {
      this.load();
      if (++n % 6 === 0 && this.rightsIncomplete) {
        this.loadRights();
      }
      // The catalog changes without this page (a new release, a source that stops answering): read it again once
      // a minute. Not without a catalog (the fallback reads Harvester), and not while an upgrade runs.
      if (n % 6 === 0 && this.releasesFrom === 'catalog' && !this.upgradeRunning) {
        this.loadKnownReleases();
      }
    }, REFRESH_MS);
  },

  beforeUnmount() {
    clearInterval(this.timer);
    clearTimeout(this.valuesTimer);
  },

  computed: {
    namespace() {
      return this.$route.params.namespace;
    },

    name() {
      return this.$route.params.id;
    },

    listRoute() {
      return { name: LIST_ROUTE, params: { cluster: BLANK_CLUSTER } };
    },

    /**
     * C56 (J-MIGRATE-05): a cluster Rancher did not create, brought in with "Import Existing", that carries the
     * Lifecycle Manager's Release API. It has no Cluster API objects: the page shows its release, the valid targets
     * and the upgrade (through Rancher's cluster proxy, as for every cluster) and its charts, and says that the rest
     * needs a cluster created by Rancher (lib/imported.ts).
     */
    imported() {
      return this.namespace === IMPORTED_NS;
    },

    /** Which parts of the page this cluster has (lib/imported.ts, sectionsFor) */
    sections() {
      return sectionsFor(this.imported);
    },

    /** The page of an imported cluster: what can be shown (lib/imported.ts, importedPageState); '' for other clusters */
    importedPage() {
      return this.imported ? importedPageState({
        rancherCluster: this.rancherCluster, rancherReady: this.rancherReady, releaseApi: this.releaseApi, releaseDenied: this.releaseDenied, release: this.release
      }) : '';
    },

    /** Name shown in the header: Rancher's display name for an imported cluster */
    displayName() {
      return this.imported ? `${ this.rancherCluster?.spec?.displayName || this.name }` : this.name;
    },

    /** Without a Release: catalog releases of the Kubernetes version the nodes run, as a hint (lib/imported.ts) */
    importedCandidates() {
      return this.importedPage === 'noRelease' ? installedCandidates(this.knownReleases, (this.nodeList || []).map((n) => n.kubelet)) : [];
    },

    /** Rancher's object for the imported cluster. Rancher Turtles creates it; only its members see it. */
    rancherCluster() {
      // C56: an imported cluster is named by Rancher's id (there are no Cluster API objects)
      if (this.imported) {
        return (this.mgmtClusters || []).find((c) => c.id === this.name) || null;
      }

      return (this.mgmtClusters || []).find((c) => {
        const l = c.metadata?.labels || {};

        return l[OWNER_LABEL] === this.name && l[OWNER_NS_LABEL] === this.namespace;
      }) || null;
    },

    rancherReady() {
      return !!this.rancherCluster && (this.rancherCluster.status?.conditions || []).some((c) => c.type === 'Ready' && c.status === 'True');
    },

    explorerRoute() {
      return this.rancherCluster ? { name: 'c-cluster-explorer', params: { cluster: this.rancherCluster.id } } : null;
    },

    objects() {
      return {
        cluster:            this.cluster,
        infra:              this.infra,
        controlPlane:       this.controlPlane,
        machineDeployments: this.machineDeployments,
        machines:           this.machines,
        rancherCluster:     this.rancherCluster,
      };
    },

    phases() {
      return progressPhases(this.objects);
    },

    waitingFor() {
      return currentPhase(this.phases);
    },

    provisioned() {
      return isProvisioned(this.phases);
    },

    state() {
      const s = this.imported ? importedState(this.rancherCluster) : clusterState(this.objects);

      // A restore stops and starts every server: neither provisioning nor an error
      if (this.activeRestore && s !== 'deleting') {
        return 'restoring';
      }
      // No control plane machine is healthy and Rancher does not reach the API: nothing is being provisioned
      if (this.controlPlaneLost && !this.rancherReady && s !== 'deleting') {
        return 'unreachable';
      }
      // An upgrade restarts the control plane, and Rancher loses the cluster for minutes: that is not provisioning
      if (this.upgradeRunning && s !== 'deleting') {
        // A change of chart values restarts no node: it is not an upgrade
        return this.configuring ? 'configuring' : 'upgrading';
      }

      return s;
    },

    /** An upgrade runs and Rancher cannot reach the cluster right now (a control plane node is restarting) */
    interrupted() {
      return this.upgradeRunning && (!this.rancherReady || !!this.releaseError);
    },

    problemList() {
      return problems(this.objects);
    },

    /**
     * Kubernetes versions the nodes really run, per pool and for the cluster. The Cluster API objects keep
     * the version the cluster was created with: an in-place upgrade does not change them.
     */
    running() {
      const nodeKubelet = this.nodeList ? this.nodeList.reduce((acc, n) => ({ ...acc, [n.name]: n.kubelet }), {}) : null;

      return runningByPool(this.machineList, nodeKubelet);
    },

    /** "v1.37.2+rke2r1", or "v1.37.2+rke2r1 on 1 node, v1.37.1+rke2r1 on 1 node" while an upgrade is under way */
    runningText() {
      return this.versionsText(this.running.all);
    },

    declaredVersion() {
      return this.controlPlane?.spec?.version || '';
    },

    pools() {
      return poolRows(this.objects).map((p) => {
        const t = this.templates[p.templateName]?.spec?.template?.spec || {};
        const running = this.running.pools[p.name] || [];

        const md = p.role === 'worker' ? this.machineDeployments.find((m) => m.metadata?.name === p.name) : null;
        const bootstrapName = md?.spec?.template?.spec?.bootstrap?.configRef?.name || '';

        return {
          ...p,
          bootstrapName,
          // The pool's name in the Cluster's topology (clusters made from a template)
          topologyName: md ? topologyPoolName(md, this.name) : '',
          // undefined: the pool's bootstrap template could not be read, so its labels are not known
          labels:       this.bootstrapTemplates[bootstrapName] ? poolLabels(this.bootstrapTemplates[bootstrapName]) : undefined,
          healthCheck:  p.role === 'worker' ? healthCheckSummary(healthCheckFor(this.healthChecks, this.name, p.name)) : null,
          running:      this.versionsText(running),
          // The declared version is worth a line of its own only when it is not what runs
          drift:        running.length > 0 && running.some((r) => r.version !== p.version),
          cpu:          t.cpu || '',
          memory:       t.memory || '',
          disk:         t.volumes?.[0]?.volumeSize || '',
          size:         templateSize(this.templates[p.templateName]),
          canScale:     p.role === 'worker' ? this.can.scaleWorkers : this.can.scaleControlPlane,
        };
      });
    },

    machineList() {
      return machineRows(this.machines);
    },

    conditionList() {
      return conditionRows(this.objects);
    },

    eventList() {
      return clusterEvents(this.events || [], this.name);
    },

    deniedList() {
      return Object.values(this.denied);
    },

    defaultMinutes() {
      return DEFAULT_UNHEALTHY_MINUTES;
    },

    workerPools() {
      return this.pools.filter((p) => p.role === 'worker');
    },

    // ---- Certificates ----

    /**
     * The nodes run another release than the machine templates name (an upgrade in place does not change
     * the templates): a replaced machine would start from the older image. Replacing every control plane
     * machine in that state would take the control plane back to the older release, so rotation is not offered.
     */
    templatesBehind() {
      const applied = appliedVersion(this.release);

      return this.pools.some((p) => p.drift) || (!!applied && !!this.createdFrom && applied !== this.createdFrom.version);
    },

    canRotate() {
      return this.can.scaleControlPlane && this.can.scaleWorkers;
    },

    certificateAge() {
      return oldestCertificates(this.nodes);
    },

    rotation() {
      return lastRotation(this.controlPlane, this.machineDeployments);
    },

    /** One row per part of the cluster a rotation was requested for */
    rotationRows() {
      const rows = [];
      const add = (role, requested, wanted) => {
        const p = rotationProgress(requested, this.machineList, role, wanted);

        if (p) {
          rows.push({
            role, requested, ...p
          });
        }
      };

      add('controlPlane', this.rotation.controlPlane, this.pools.filter((p) => p.role === 'controlPlane').reduce((n, p) => n + p.desired, 0));
      add('worker', this.rotation.workers, this.workerPools.filter((p) => this.machineDeployments.find((m) => m.metadata?.name === p.name)?.spec?.rollout?.after).reduce((n, p) => n + p.desired, 0));

      return rows;
    },

    // ---- Rancher's own pages for the imported cluster ----

    membersRoute() {
      return this.rancherCluster ? { name: 'c-cluster-product-members', params: { cluster: this.rancherCluster.id, product: 'explorer' } } : null;
    },

    projectsRoute() {
      return this.rancherCluster ? { name: 'c-cluster-product-projectsnamespaces', params: { cluster: this.rancherCluster.id, product: 'explorer' } } : null;
    },

    // ---- etcd snapshots ----

    snapshotList() {
      return snapshotRows(this.snapshots).map((s) => ({ ...s, sizeText: sizeText(s.size) }));
    },

    schedule() {
      return snapshotSchedule(this.controlPlane);
    },

    /**
     * Snapshots that exist only as files on control plane nodes. Replacing the control plane machines
     * (a schedule change, a certificate rotation) deletes them with the machines' disks.
     */
    snapshotsOnNodes() {
      return this.snapshotList.filter((sn) => !sn.s3).length;
    },

    /** The S3 target as typed; null when the box is not ticked */
    typedS3() {
      const f = this.scheduleTo;

      return f.s3 ? {
        endpoint: f.endpoint, bucket: f.bucket, folder: f.folder, region: f.region, skipTlsVerify: !!f.skipTlsVerify
      } : null;
    },

    /** True when the S3 target or its keys change: then both keys are needed, and a new Secret is written */
    s3Changes() {
      return !sameS3(this.typedS3, this.schedule.s3Config) || (!!this.typedS3 && (!!this.scheduleTo.accessKey || !!this.scheduleTo.secretKey));
    },

    s3Invalid() {
      if (!this.typedS3 || !this.s3Changes) {
        return [];
      }

      return [...invalidS3(this.typedS3), ...(this.scheduleTo.accessKey ? [] : ['accessKey']), ...(this.scheduleTo.secretKey ? [] : ['secretKey'])];
    },

    scheduleChanged() {
      const retention = Number(this.scheduleTo.retention);

      if (!validCron(this.scheduleTo.cron) || !validRetention(retention) || this.s3Invalid.length || this.caInvalid) {
        return false;
      }

      return this.scheduleTo.cron.trim() !== this.schedule.cron || retention !== this.schedule.retention || !this.schedule.stated || this.s3Changes || this.caChanges;
    },

    /** Snapshots taken on request, by name: these can be deleted from the page */
    deletableSnapshots() {
      return onDemandSnapshots(this.snapshotList).reduce((acc, sn) => ({ ...acc, [sn.name]: sn }), {});
    },

    /** State of the delete Jobs of this page by snapshot name */
    snapshotDeleteStates() {
      return snapshotDeletes(this.snapshotDeleteJobs);
    },

    /** The CA certificate as typed, and why it cannot be used ('' when it can, or when none is typed) */
    caTyped() {
      return `${ this.scheduleTo.caPem || '' }`.trim();
    },

    caInvalid() {
      if (!this.scheduleTo.s3 || !this.caTyped) {
        return '';
      }
      if (!pemCertificates(this.caTyped)) {
        return 'notPem';
      }

      return this.scheduleTo.skipTlsVerify ? 'notVerified' : '';
    },

    /** True when the CA certificate of the endpoint changes: a new one is typed, or the current one is removed */
    caChanges() {
      return !!this.scheduleTo.s3 && (!!this.caTyped || (!!this.scheduleTo.removeCa && !!this.schedule.s3CaSecret));
    },

    // ---- restore from a snapshot ----

    /** The restores of this cluster, newest first */
    restoreList() {
      return restoreViews(this.restores, this.name);
    },

    /** The restore that runs now, if any */
    activeRestore() {
      return runningRestore(this.restoreList);
    },

    /** The newest restore that has ended; shown until the next one */
    lastRestore() {
      return this.activeRestore ? undefined : this.restoreList[0];
    },

    /** The running restore has had no status for too long: the controller does not act on it */
    restoreNotPickedUp() {
      return notPickedUp(this.activeRestore, this.lastRefresh ? Date.parse(this.lastRefresh) : Date.now());
    },

    /** "3 min 20 s" since the request of the running restore, as of the last refresh */
    restoreElapsed() {
      return this.activeRestore ? durationText(secondsBetween(this.activeRestore.requested, this.lastRefresh)) : '';
    },

    controlPlaneHealth() {
      return controlPlaneHealth(this.machines, this.controlPlane);
    },

    // ---- rebuild after the loss of every control plane machine ----

    /** The copy of the S3 rows this page keeps on the Cluster object; null when there is none */
    snapshotRecord() {
      return parseSnapshotRecord(this.cluster);
    },

    /** Why the rebuild is not offered ('' when it is). `notLost` whenever one control plane machine is healthy. */
    lostBlock() {
      return lostBlock({
        api:            this.restoreApi,
        canCreate:      this.canRestore,
        restoreRunning: !!this.activeRestore,
        health:         this.controlPlaneHealth,
        reachable:      this.rancherReady,
        s3Target:       !!this.schedule.s3Config,
        deleting:       !!this.cluster?.metadata?.deletionTimestamp,
      });
    },

    /** No control plane machine is healthy on a cluster that had a control plane, and no restore runs */
    controlPlaneLost() {
      return this.controlPlaneHealth?.lost === true && !this.activeRestore;
    },

    lostBlockText() {
      const b = this.lostBlock;

      return b && !['notLost', 'unknown', 'noController', 'noRight', 'restoreRunning'].includes(b) ? this.t(`elemental3.restore.lost.block.${ b }`) : '';
    },

    /** The snapshot a rebuild waits to be confirmed for: a row of the copy, or the name typed by hand */
    lostCandidate() {
      if (!this.confirmLost) {
        return undefined;
      }

      return (this.snapshotRecord?.rows || []).find((r) => r.name === this.confirmLost) || {
        name: this.confirmLost, s3: true, created: '', size: 0, location: '', typed: true
      };
    },

    lostOtherValid() {
      return validSnapshotName(this.lostOther.trim());
    },

    /**
     * The release the Lifecycle Manager had applied when the copy was written, when it is not the one the
     * machines are created from (not known for every cluster): the cluster was upgraded in place, and a rebuilt
     * control plane starts from the node image it was created with. null otherwise.
     */
    lostReleaseBehind() {
      const ran = this.snapshotRecord?.release || '';
      const created = this.createdFrom?.version || '';

      return ran && ran !== created ? { ran, created } : null;
    },

    /**
     * The unsafe rebuild (lib/topology.ts, rebuildVersionGap): the cluster was made from a template and upgraded in
     * place across a minor version, so a rebuilt control plane would start an older Kubernetes on newer data. Read
     * from everything that says what the cluster runs or ran: the nodes, the Machine objects (they stay readable
     * when the cluster is lost), the Release applied in place and the release of the copied snapshot list.
     */
    classRebuildGap() {
      const kubelets = this.nodeList ? this.nodeList.map((n) => n.kubelet) : [];
      const recorded = (this.machines || []).map((m) => m?.status?.nodeInfo?.kubeletVersion);

      return rebuildVersionGap(this.cluster, [...kubelets, ...recorded, appliedVersion(this.release), this.snapshotRecord?.release]);
    },

    /**
     * The release cannot be read: it is recorded in the cluster itself, this page has not read the cluster since it
     * was opened, and a restore runs or Rancher does not reach a cluster it had imported
     */
    releaseUnreadable() {
      return !this.release && !this.lastWorkloadRead && !!this.rancherCluster && (!!this.activeRestore || (!this.rancherReady && this.controlPlaneHealth?.initialized === true));
    },

    /** Everything the page looks at before it offers a restore (lib/restore.ts, restoreBlock) */
    restoreFacts() {
      const jobRunning = this.snapshotJob?.state === 'running' || Object.values(this.snapshotDeleteStates).includes('running');

      return {
        api:                this.restoreApi,
        canCreate:          this.canRestore,
        restoreRunning:     !!this.activeRestore,
        reachable:          this.rancherReady,
        health:             this.controlPlaneHealth,
        serversNotReady:    serversNotReady(this.nodes),
        paused:             this.cluster?.spec?.paused === true,
        upgradeRunning:     this.upgradeRunning,
        configuring:        this.configuring,
        rollout:            rolloutRunning(this.controlPlane, this.machineDeployments, this.machines),
        snapshotJobRunning: jobRunning,
      };
    },

    /** Why no restore can be started now ('' when one can) */
    restoreBlock() {
      return restoreBlock(this.restoreFacts);
    },

    restoreHidden() {
      return restoreHidden(this.restoreBlock);
    },

    /** The reason as a sentence */
    restoreBlockText() {
      const b = this.restoreBlock;

      if (!b || b === 'unknown') {
        return '';
      }

      return this.t(`elemental3.restore.block.${ b }`, {
        right:   rightText(RESTORE_API, this.restoreApi === 'denied' ? 'list' : 'create', this.namespace),
        healthy: this.controlPlaneHealth?.healthy || 0,
        total:   this.controlPlaneHealth?.total || 0,
        nodes:   (this.restoreFacts.serversNotReady || []).join(', '),
        what:    this.restoreFacts.rollout,
      }, true);
    },

    /** When the cluster last changed its release; '' when it never did */
    upgradedAt() {
      return lastUpgradeTime(this.release);
    },

    /** Per row of the snapshot list (node/name/location): why that snapshot cannot be restored, '' when it can */
    restoreRowBlocks() {
      const names = this.nodes ? this.nodes.map((n) => n.metadata?.name || '') : null;

      return this.snapshotList.reduce((acc, sn) => ({ ...acc, [this.snapshotKey(sn)]: rowBlock(sn, names, this.upgradedAt) }), {});
    },

    /** The row whose restore waits for confirmation */
    restoreCandidate() {
      return this.confirmRestore ? this.snapshotList.find((sn) => this.snapshotKey(sn) === this.confirmRestore) : undefined;
    },

    restoreConfirmed() {
      return confirmed(this.restoreTyped, this.name);
    },

    /** The newest snapshot Job of this page, with its state */
    snapshotJob() {
      const jobs = [...this.snapshotJobs].sort((a, b) => `${ b.metadata?.creationTimestamp }`.localeCompare(`${ a.metadata?.creationTimestamp }`));

      return jobs.length ? { name: jobs[0].metadata.name, state: snapshotJobState(jobs[0]) } : null;
    },

    // ---- Values of the charts of the release ----

    componentList() {
      return componentRows(this.helmCharts, this.release).map((c) => ({
        ...c, customText: valuesText(c.custom), effectiveText: valuesText(c.effective), customKeys: c.custom ? Object.keys(c.custom).length : 0
      }));
    },

    /** Why values cannot be changed now: '' when they can */
    configureBlock() {
      return configureBlock(this.release);
    },

    /**
     * C67: the upgrade (or the change of values) failed because of a chart: its values can be corrected on the tab, and the
     * failure is shown next to that chart. null otherwise (lib/components.ts chartFailure states the rule).
     */
    chartFix() {
      return chartFailure(this.release);
    },

    /** Chart version of the Lifecycle Manager on the cluster (its HelmChart), '' when not read */
    lcmChartVersion() {
      return (this.componentList.find((c) => c.chart === 'elemental-lifecycle-manager') || {}).version || '';
    },

    /**
     * C72: the upgrade options offer the time limit of the Kubernetes phase only when the cluster's Lifecycle Manager
     * (its webhook checks the Release that "Upgrade" writes) is known to have the field (0.3.1-e3p.39 or later)
     */
    lcmNodeTimeout() {
      return lcmHasNodeTimeout(this.lcmChartVersion) === 'yes';
    },

    nodeTimeoutLcm() {
      return NODE_TIMEOUT_LCM;
    },

    /** The Lifecycle Manager from which a chart that refuses its values in an upgrade is reported failed */
    chartReportLcm() {
      return CHART_REPORT_LCM;
    },

    /** An upgrade waits in a chart phase on a Lifecycle Manager that would not report a chart that refuses its values */
    chartWaitUnreported() {
      return chartWaitWithoutReport(this.release, this.lcmChartVersion);
    },

    /** The last change of chart values: its state and what the Lifecycle Manager says about it */
    componentChange() {
      return componentChange(this.release);
    },

    /** The Lifecycle Manager is applying a change of chart values and nothing else */
    configuring() {
      return this.upgradeRunning && componentsOnly(this.release);
    },

    editedComponent() {
      return this.componentList.find((c) => c.chart === this.valuesChart) || null;
    },

    typedValues() {
      return parseValues(this.valuesText);
    },

    valuesChanged() {
      return !!this.editedComponent && !this.typedValues.error && !sameValues(this.typedValues.values, this.editedComponent.custom);
    },

    /** The user's values of the chart before and after, line by line, shown under the row while typing */
    valuesDiff() {
      return this.editedComponent && !this.typedValues.error ? diffLines(this.editedComponent.customText, valuesText(this.typedValues.values)) : [];
    },

    /** 'unchanged' | 'invalid' | 'checking' | 'refused' | 'ready': Apply is offered only when 'ready' */
    valuesState() {
      return valuesApplyState({
        changed:     this.valuesChanged,
        invalid:     !!this.typedValues.error,
        text:        this.valuesText,
        checkedText: this.valuesCheckedText,
        checking:    this.valuesChecking,
        refusal:     this.valuesDryRun,
      });
    },

    /** Values can be typed into the rows: a Release exists, nothing blocks a change, the user may write it */
    valuesEditable() {
      return !this.configureBlock && !this.releaseDenied;
    },

    endpoint() {
      const e = this.infra?.spec?.controlPlaneEndpoint || this.cluster?.spec?.controlPlaneEndpoint;

      return e?.host ? `${ e.host }:${ e.port || 6443 }` : '';
    },

    // ---- Elemental release ----

    /** Release the cluster was created from, recorded by the create form */
    createdFrom() {
      return parseManifestRef(this.cluster?.metadata?.annotations?.[RELEASE_ANNOTATION] || '');
    },

    /** What the cluster runs: the Lifecycle Manager's word when a Release was applied, else what it was created from */
    currentRelease() {
      const applied = appliedVersion(this.release);

      if (applied && this.release?.spec?.registry) {
        return { registry: this.release.spec.registry, version: applied };
      }

      return this.createdFrom;
    },

    upgrade() {
      return upgradeState(this.release);
    },

    upgradePhaseList() {
      return upgradePhases(this.release);
    },

    nodeList() {
      return this.nodes ? nodeFacts(this.nodes) : null;
    },

    offered() {
      return offeredReleases(this.knownReleases, this.currentRelease, currentLineage(this.currentRelease, this.knownReleases), this.lowestKubernetes);
    },

    /**
     * The Kubernetes version a skipped minor is judged against (C54): the lowest one a node runs, as the Lifecycle
     * Manager's webhook does; the catalog's word on the current release when the nodes are not known.
     */
    lowestKubernetes() {
      const all = this.running?.all || [];

      return all.length ? all[all.length - 1].version : currentKubernetes(this.currentRelease, this.knownReleases);
    },

    releaseOptions() {
      const here = this.currentRelease?.registry || '';

      return this.offered.filter((o) => !o.blocked).map((o) => {
        // Catalog entries: version, stale mark, Kubernetes, OS, and the catalog source when the repository is another one
        if (o.source === 'catalog') {
          return {
            value: manifestRef(o),
            label: catalogLabel(o, here, { stale: this.t('elemental3.release.stale'), source: (name) => this.t('elemental3.release.fromSource', { source: name }) })
          };
        }
        // Without a catalog: the repository is named only when the release comes from another one than the current release
        const base = this.t(o.registry === here || !here ? 'elemental3.release.option' : 'elemental3.release.optionFrom', {
          version: o.version, registry: o.registry, source: this.t(`elemental3.release.source.${ o.source }`)
        });

        return { value: manifestRef(o), label: base };
      });
    },

    /** The catalog entry the selected or typed target names; undefined for a target the catalog does not hold. */
    picked() {
      const known = pickedRelease(this.offered, this.target);

      return known && known.source === 'catalog' ? known : undefined;
    },

    /** The catalog entry of the release the cluster runs when that release was withdrawn; undefined otherwise */
    currentWithdrawn() {
      const known = pickedRelease(this.knownReleases, this.currentRelease);

      return known && known.withdrawn ? known : undefined;
    },

    /** Text of the banner about a withdrawn current release; '' when it is not withdrawn */
    currentWithdrawnText() {
      const c = this.currentWithdrawn;

      return c ? this.t('elemental3.release.currentWithdrawn', { version: c.version, reason: withdrawnReason(c) || this.t('elemental3.release.noReason') }) : '';
    },

    /** Text of the banner about a selected or typed target that was withdrawn; '' otherwise */
    pickedWithdrawnText() {
      const p = this.picked;

      return p && p.withdrawn ? this.t('elemental3.release.pickedWithdrawn', { version: p.version, reason: withdrawnReason(p) || this.t('elemental3.release.noReason') }) : '';
    },

    /** One line about the picked catalog entry: the whole manifest reference, Kubernetes, OS, catalog source */
    pickedNote() {
      const p = this.picked;

      return p ? [manifestRef(p), componentText(p), p.catalogSource ? this.t('elemental3.release.catalogSource', { source: p.catalogSource }) : ''].filter((x) => !!x).join(' · ') : '';
    },

    /** One line under the picker that says where its list comes from */
    releaseListNote() {
      if (this.releasesFrom === 'catalog') {
        return this.staleSources.length ? this.t('elemental3.release.catalog.stale', { sources: this.staleSources.join(', ') }) : this.t('elemental3.release.catalog.installed');
      }

      return this.t(`elemental3.release.catalog.${ this.catalogState }`);
    },

    /** Known releases that are not valid targets: one line per reason. The current release itself is not listed. */
    notOffered() {
      return notOfferedGroups(this.offered, this.currentRelease?.version).map((g) => this.t(g.more ? 'elemental3.release.notOfferedMore' : 'elemental3.release.notOffered', {
        count: g.count, versions: g.versions.join(', '), more: g.more, why: this.t(`elemental3.release.blocked.${ g.blocked }`)
      }));
    },

    /** The picker's value as text: a reference chosen from the list, or what was typed */
    targetText() {
      return pickedText(this.targetKey);
    },

    /** The selected or typed target. A bare version takes the registry the cluster's release comes from. */
    target() {
      const key = this.targetText;

      if (!key) {
        return null;
      }

      // A bare version takes the repository of the cluster's release; without one, the catalog's (0.7.9)
      return targetFor(key, this.release?.spec?.registry || '', this.currentRelease?.registry || '', this.knownReleases);
    },

    /** The release the Lifecycle Manager reports as applied, with its repository; null while none is or an upgrade runs */
    appliedRef() {
      const version = appliedVersion(this.release);

      return version && this.upgrade === 'applied' && this.release?.spec?.registry ? { registry: this.release.spec.registry, version } : null;
    },

    /** The ClusterClass the cluster was made from ("created from a template"); null when its objects were written one by one */
    classRef() {
      return classRefOf(this.cluster);
    },

    /**
     * On a cluster made from a template every change goes through the Cluster object: Cluster API's topology
     * controller owns the other objects and puts a direct change back (lib/topology.ts).
     */
    classMade() {
      return !!this.classRef;
    },

    /**
     * Why "start new machines at release X" is not offered on a cluster made from a template, when it would
     * be on another cluster: after an upgrade in place the image the Cluster names is not one of the release.
     */
    classImageNote() {
      if (!nodeImageBlocked(this.cluster) || !this.appliedRef || !Array.isArray(this.harvesterImages)) {
        return '';
      }
      const variables = this.cluster?.spec?.topology?.variables || [];
      const image = `${ variables.find((v) => v?.name === 'image')?.value || '' }`;
      const vmNamespace = `${ variables.find((v) => v?.name === 'vmNamespace')?.value || '' }`;
      const ofRelease = nodeImagesOfRelease(this.harvesterImages, this.appliedRef, vmNamespace).map((i) => i.name);

      if (!image || ofRelease.includes(image)) {
        return '';
      }

      return this.t('elemental3.template.imageNote', { release: this.appliedRef.version, image }, true);
    },

    /** The upgrade by replacement of a cluster made from a template: whether it can start, and the change (lib/topology.ts) */
    replace() {
      const known = this.target ? this.knownReleases.find((r) => r.version === this.target.version && (!r.registry || !this.target.registry || r.registry === this.target.registry)) : null;

      return replacePlan({
        cluster:        this.cluster,
        target:         this.target ? { ...this.target, kubernetes: known?.kubernetes || '' } : null,
        images:         this.harvesterImages,
        kubelets:       this.nodeList ? this.nodeList.map((n) => n.kubelet).filter((k) => !!k) : null,
        upgradeRunning: this.upgradeRunning,
        rolloutRunning: !!this.activeRestore || !!rolloutRunning(this.controlPlane, this.machineDeployments, this.machines),
      });
    },

    /** The text of the plan: the control plane first only when the Kubernetes version changes (L49, finding 3) */
    replacePlanKey() {
      return replaceOrder(this.replace) === 'controlPlaneFirst' ? 'elemental3.replaceUpgrade.plan' : 'elemental3.replaceUpgrade.planTogether';
    },

    replaceBlocks() {
      return this.replace.blocks.map((b) => this.t(`elemental3.replaceUpgrade.block.${ b.code }`, b.params || {}, true));
    },

    /** A replacement that is under way: the Release names the strategy and is not applied yet */
    replacing() {
      if (!this.classMade || releaseStrategy(this.release) !== 'Replace' || !this.upgradeRunning) {
        return null;
      }

      // Counted by machine (new machines of the target's node image), not by version: L49, finding 2
      return replacementProgress(this.cluster, this.machines, {
        controlPlane: this.controlPlane, machineDeployments: this.machineDeployments, templates: this.templates
      });
    },

    /** What to do about the machine templates after an upgrade in place (lib/nodeimage.ts) */
    nodeImage() {
      const pools = this.pools.map((p) => ({
        role: p.role, pool: p.name, templateName: p.templateName, template: this.templates[p.templateName]
      }));
      const first = pools.map((p) => `${ p.template?.spec?.template?.spec?.volumes?.find((v) => !!v?.imageName)?.imageName || '' }`).find((n) => n.includes('/')) || '';
      const busy = !!this.busy || this.upgradeRunning || !!this.activeRestore || !!rolloutRunning(this.controlPlane, this.machineDeployments, this.machines);

      // Never on a cluster made from a template: an edited template would make Cluster API replace the pool's
      // machines by machines with the OLD image (classImageNote says so on the page)
      return nodeImagePlan(nodeImageBlocked(this.cluster) ? null : this.appliedRef, pools, this.harvesterImages, first.split('/')[0], busy);
    },

    /** No Release yet although the cluster's Lifecycle Manager serves the API and the page knows what the cluster was created from */
    canRecordInstalled() {
      return !this.release && this.releaseApi === true && !!this.createdFrom && this.rancherReady && !this.releaseDenied;
    },

    targetInvalid() {
      return !!this.targetText && !this.target;
    },

    /**
     * Ready for an upgrade: Rancher has finished changing the imported cluster. null while the workload
     * cluster cannot be read at all (not imported yet, or not visible), and while an upgrade runs.
     */
    readiness() {
      if (!this.rancherReady || !this.readinessRead || this.upgradeRunning) {
        return null;
      }

      return upgradeReadiness({
        ...this.readinessFacts, releaseApi: this.releaseApi, nodes: this.nodes, catchUp: this.lcmCatchUp
      });
    },

    /** Title and explanation of the readiness box: the reason for waiting is not always Rancher's set-up */
    readinessText() {
      if (this.readiness && this.readiness.state === 'waiting' && (this.readiness.because === 'catchUp' || this.readiness.because === 'upgrade')) {
        return this.readiness.because;
      }

      return this.readiness ? this.readiness.state : '';
    },

    /** C59 (L54): the note under the failed attempts; after a fallback nothing is tried again by itself */
    attemptsNote() {
      return failedAttemptsNote(this.upgradeRunning, this.lcmTrialFallbacks.length);
    },

    /** C58: nodes that fell back from the trial boot of their new operating system (Release status.trialFallbacks) */
    lcmTrialFallbacks() {
      return trialFallbacks(this.release);
    },

    /** C58: the Chart values tab while Rancher does not reach the cluster: imported once (or imported), or never */
    componentsAwayKey() {
      return this.imported || this.rancherCluster ? 'elemental3.components.notReachable' : 'elemental3.components.notImported';
    },

    /** Attempts of upgrade jobs that ended without success and were tried again (Release status.failedAttempts) */
    lcmFailedAttempts() {
      return failedAttempts(this.release);
    },

    /** How the upgrade that waits before its start can be given up (lib/release.ts, giveUp) */
    giveUpPlan() {
      return giveUp(this.release, this.knownReleases);
    },

    /** Control plane and worker node counts as the cluster reports them now; 0 = not known */
    nodeCounts() {
      const nodes = this.nodeList || [];
      const cp = nodes.filter((n) => /control-plane|etcd/.test(n.roles)).length;

      return { cp, workers: nodes.length - cp };
    },

    preflightChecks() {
      // The catalog's word on the target, selected or typed: a withdrawn release is refused here (0.7.7).
      // Where the picker does not read the catalog there is nothing to say and the check is left out.
      const entry = this.releasesFrom === 'catalog' ? (this.picked || null) : undefined;

      return preflight(this.nodeList, this.release, this.target, this.dryRunFor === this.targetText ? this.dryRunError : undefined, this.currentRelease?.version, this.readiness ? this.readiness.state : 'unknown', entry)
        .map((c) => (c.key === 'settled' ? { ...c, params: { ...c.params, because: ['catchUp', 'upgrade'].includes(this.readinessText) ? this.readinessText : 'setup' } } : c));
    },

    /** What is wrong with the rollout options as typed; empty when they can be sent */
    rolloutIssues() {
      const nodes = this.nodeList || [];
      const cp = nodes.filter((n) => /control-plane|etcd/.test(n.roles)).length;

      return rolloutProblems(this.rollout, cp, nodes.length - cp);
    },

    /** A failed upgrade: phase, nodes, reason, and whether the Lifecycle Manager still tries by itself */
    failure() {
      return upgradeFailure(this.release);
    },

    /** The checks the Lifecycle Manager made in the cluster before the upgrade (Release status.preflight) */
    lcmPreflight() {
      return clusterPreflight(this.release);
    },

    /** Machines that joined after the release was applied and are being brought to it (Release status.catchUp) */
    lcmCatchUp() {
      return catchUp(this.release);
    },

    /** The progress value the Lifecycle Manager states (Release status.progress) */
    lcmProgress() {
      return releaseProgress(this.release);
    },

    canUpgrade() {
      const base = !!this.target && !this.busy && !this.activeRestore && preflightPassed(this.preflightChecks);

      if (this.classMade && this.replaceMachines) {
        return base && !this.replace.blocks.length;
      }

      // On a cluster made from a template an upgrade in place is not started while Cluster API replaces machines
      return base && !this.rolloutIssues.length && !(this.classMade && !!rolloutRunning(this.controlPlane, this.machineDeployments, this.machines));
    },

    /** True while a control is disabled for lack of a right: only then are the rights asked again */
    rightsIncomplete() {
      return !this.can.scaleWorkers || !this.can.scaleControlPlane || !this.can.deleteCluster || (this.restoreApi === 'served' && this.canRestore !== true);
    },

    upgradeRunning() {
      return ['pending', 'inProgress'].includes(this.upgrade);
    },
  },

  watch: {
    targetText() {
      this.dryRunError = undefined;
      this.dryRunFor = '';
      if (this.target) {
        this.dryRunRelease();
      }
    },

    appliedRef() {
      this.loadNodeImages();
    },

    // The strategy is part of the object the cluster is asked about, and the replacement needs the Harvester's images
    replaceMachines(neu) {
      this.dryRunError = undefined;
      this.dryRunFor = '';
      if (neu) {
        this.loadNodeImages(true);
      }
      if (this.target) {
        this.dryRunRelease();
      }
    },

    // The options are part of the object the cluster is asked about: ask again when they change
    rollout: {
      deep: true,
      handler() {
        this.dryRunError = undefined;
        this.dryRunFor = '';
        if (this.target && !this.rolloutIssues.length) {
          this.dryRunRelease();
        }
      },
    },

    // The options of the cluster's Release are the starting point, once per Release (not at every refresh)
    release(neu) {
      const key = neu ? `${ neu.metadata?.name }/${ neu.metadata?.generation }` : '';

      this.loadNodeImages();

      if (neu && key !== this.rolloutFrom && !this.showRollout) {
        this.rolloutFrom = key;
        this.rollout = rolloutOf(neu);
        this.rolloutLowered = [];
        this.fitInheritedRollout();
      }
      if (!this.giveUpPlan.how) {
        this.giveUpAsk = false;
      }
    },

    // The pool may have shrunk since the options were written: options nobody is looking at follow the cluster
    nodeCounts() {
      this.fitInheritedRollout();
    },

    rancherReady(neu, old) {
      if (neu && !old) {
        this.loadWorkload();
      }
    },

    /** A restore has ended: what the page read from the cluster before is from another time */
    activeRestore(neu, old) {
      if (neu) {
        this.closeLost();
      }
      if (old && !neu) {
        this.snapshotsRead = 0;
        this.helmChartsRead = 0;
        this.readinessRead = 0;
      }
    },
  },

  methods: {
    // Every request of the page: a 401 from the workload cluster or from Harvester must not log the user out,
    // which would delete the token the session runs on (lib/request.ts)
    request(method, url, data, contentType) {
      return this.$store.dispatch('management/request', requestOptions(method, url, data, contentType));
    },

    mgmt(method, path, data, contentType) {
      return this.request(method, `${ MGMT_API }${ path }`, data, contentType);
    },

    /**
     * One change of a cluster made from a template: a JSON patch of the Cluster that tests the version that
     * was read (lib/topology.ts). A Cluster that changed in between is refused by the API server (409 or 422);
     * the page has read again by the time the user tries once more.
     */
    async patchTopology(patch) {
      this.cluster = await this.mgmt('patch', objectPath(API.cluster, this.namespace, this.name), patch, 'application/json-patch+json');
    },

    workload(method, path, data, contentType) {
      return this.request(method, `/k8s/clusters/${ this.rancherCluster.id }${ path }`, data, contentType);
    },

    deny(key, api, verb, namespaced = true) {
      this.denied = { ...this.denied, [key]: rightText(api, verb, namespaced ? this.namespace : undefined) };
    },

    allow(key) {
      if (this.denied[key]) {
        const d = { ...this.denied };

        delete d[key];
        this.denied = d;
      }
    },

    /** Reads everything again. Each read that is refused is remembered and named on the page. */
    async load() {
      if (this.imported) {
        await this.loadImported();

        return;
      }
      const ns = this.namespace;
      const selector = `?labelSelector=${ encodeURIComponent(`${ CLUSTER_NAME_LABEL }=${ this.name }`) }`;

      try {
        this.cluster = await this.mgmt('get', objectPath(API.cluster, ns, this.name));
        this.notFound = false;
        this.loadError = '';
      } catch (e) {
        if (httpStatus(e) === 404) {
          this.notFound = true;
          this.cluster = null;
          if (this.identityPending) {
            await this.removeIdentity();
          }
        } else {
          this.loadError = errorText(e);
        }

        return;
      }

      const infraName = this.cluster.spec?.infrastructureRef?.name;
      const cpName = this.cluster.spec?.controlPlaneRef?.name;
      const optional = async(fn, fallback) => {
        try {
          return await fn();
        } catch (e) {
          return fallback;
        }
      };
      const guarded = async(key, api, fn) => {
        try {
          const r = await fn();

          this.allow(key);

          return r?.items || [];
        } catch (e) {
          if (httpStatus(e) === 403) {
            this.deny(key, api, 'list');
          }

          return null;
        }
      };

      const [infra, cp, mds, templates, bootstraps, checks, machines, events] = await Promise.all([
        optional(() => (infraName ? this.mgmt('get', objectPath(API.infraCluster, ns, infraName)) : null), null),
        optional(() => (cpName ? this.mgmt('get', objectPath(API.controlPlane, ns, cpName)) : null), null),
        optional(() => this.mgmt('get', collectionPath(API.md, ns) + selector), { items: [] }),
        optional(() => this.mgmt('get', collectionPath(API.infraMachine, ns)), { items: [] }),
        optional(() => this.mgmt('get', collectionPath(API.bootstrap, ns)), { items: [] }),
        optional(() => this.mgmt('get', collectionPath(MHC_API, ns)), null),
        guarded('machines', READ_API.machine, () => this.listMachines(ns, selector)),
        guarded('events', READ_API.event, () => this.mgmt('get', collectionPath(READ_API.event, ns))),
      ]);

      this.infra = infra;
      this.loadCredential();
      this.controlPlane = cp;
      this.machineDeployments = mds?.items || [];
      this.templates = (templates?.items || []).reduce((acc, t) => ({ ...acc, [t.metadata.name]: t }), {});
      this.bootstrapTemplates = (bootstraps?.items || []).reduce((acc, t) => ({ ...acc, [t.metadata.name]: t }), {});
      this.healthChecks = checks ? (checks.items || []) : null;
      this.machines = machines;
      this.events = events;
      // The restore objects live on the management cluster: they are read also while the cluster's API is away
      await this.loadRestores();
      this.lastRefresh = new Date().toISOString();

      if (this.rancherReady) {
        await this.loadWorkload();
      }
    },

    /**
     * C56: an imported cluster. Rancher's object is read again (it can appear or become ready after the page was
     * opened), then the workload cluster through Rancher's proxy. Nothing on the management cluster is read or written.
     */
    async loadImported() {
      // Rancher's store keeps its clusters current; asked again only while this one is not among them
      if (!this.rancherCluster) {
        try {
          this.mgmtClusters = await this.$store.dispatch('management/findAll', { type: MANAGEMENT.CLUSTER, opt: { force: true } });
        } catch (e) {}
      }
      this.notFound = !this.rancherCluster;
      this.loadError = '';
      this.lastRefresh = new Date().toISOString();
      if (this.rancherReady) {
        await this.loadWorkload();
      }
    },

    /**
     * When does the credential of the Harvester provider expire? The HarvesterCluster says it (what Rancher stated
     * when the identity was made), or names the token, whose expiry Rancher shows. The Secret itself is not read: a
     * tenant may not. Rancher is only ever asked with GET here, and never fails the page.
     */
    async loadCredential() {
      const ref = this.infra?.spec?.identitySecret;

      if (!ref?.name) {
        return;
      }
      // On a cluster made from a template the form records the identity on the Cluster: the HarvesterCluster is the controller's
      const id = recordedIdentity(this.classMade ? this.cluster : this.infra);
      const key = `${ ref.name }/${ id.token?.name || '' }/${ id.expiresAt }`;

      if (key === this.credentialFor && this.credential && this.credential.state !== 'unknown') {
        this.credential = credentialState(id.token, id.expiresAt ? { expiresAt: id.expiresAt } : this.credentialToken);

        return;
      }
      this.credentialFor = key;
      let tokenObject = id.expiresAt ? { expiresAt: id.expiresAt } : null;

      if (!tokenObject && id.tokenPath) {
        try {
          tokenObject = await this.request('get', id.tokenPath);
        } catch (e) {
          tokenObject = null;
        }
      }
      this.credentialToken = tokenObject;
      this.credential = credentialState(id.token, tokenObject);
    },

    /**
     * Renew the credential with the rights a tenant has on Secrets (create and delete, nothing else): a new
     * kubeconfig of the logged-in user is made first (so that nothing is deleted when that fails), the identity
     * Secret is deleted and created again with it, and the new token's name is recorded on the HarvesterCluster.
     */
    async renewCredential() {
      const ref = this.infra?.spec?.identitySecret;
      const harvester = (this.mgmtClusters || []).find((c) => c.id === this.harvesterId());

      if (this.busy || !ref?.name) {
        return;
      }
      const ns = ref.namespace || this.namespace;
      const path = objectPath(API.secret, ns, ref.name);

      this.busy = 'credential';
      this.actionError = '';
      this.credentialNote = '';
      try {
        if (!harvester) {
          throw new Error(this.t('elemental3.credential.noHarvester'));
        }
        const identity = await makeIdentity(harvester, (url, data) => this.request('post', url, data));
        const kubeconfig = identity.kubeconfig;

        try {
          await this.mgmt('delete', path);
        } catch (e) {
          if (httpStatus(e) !== 404) {
            throw e;
          }
        }
        const secret = renewedIdentity(ref.name, ns, kubeconfig, this.cluster, { [CLUSTER_NAME_LABEL]: this.name });
        let created = false;
        let last = null;

        // The old Secret may still be going: try for a few seconds
        for (let i = 0; i < 10 && !created; i++) {
          try {
            await this.mgmt('post', collectionPath(API.secret, ns), secret);
            created = true;
          } catch (e) {
            last = e;
            if (httpStatus(e) !== 409) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
        if (!created) {
          // The cluster has no credential now: say exactly that, and that the same click tries again
          throw new Error(this.t('elemental3.credential.createFailed', { error: errorText(last) }, true));
        }
        try {
          if (this.classMade) {
            this.cluster = await this.mgmt('patch', objectPath(API.cluster, this.namespace, this.name), recordIdentityPatch(identity), 'application/merge-patch+json');
          } else {
            this.infra = await this.mgmt('patch', objectPath(API.infraCluster, this.namespace, this.infra.metadata.name), recordIdentityPatch(identity), 'application/merge-patch+json');
          }
        } catch (e) {
          this.credentialNote = this.t('elemental3.credential.notRecorded', { error: errorText(e) }, true);
        }
        this.credentialFor = '';
        await this.loadCredential();
      } catch (e) {
        this.actionError = this.t('elemental3.credential.renewFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /** The EtcdRestore objects of the namespace. 404: no restore controller is installed; 403: not this user's to read. */
    async loadRestores() {
      try {
        this.restores = (await this.mgmt('get', collectionPath(RESTORE_API, this.namespace)))?.items || [];
        this.restoreApi = 'served';
        this.restoreReadError = '';
      } catch (e) {
        const status = httpStatus(e);

        if (status === 404 || status === 403) {
          this.restores = null;
          this.restoreApi = status === 404 ? 'absent' : 'denied';
          this.restoreReadError = '';
        } else {
          // Any other failure says nothing about the backend: what was read before stays
          this.restoreReadError = errorText(e);
        }
      }
    },

    /**
     * Machines of the cluster. A user whose rights name the cluster's objects one by one (Rancher's
     * per-cluster owner Role) is refused a plain list; Rancher's own API lists what such a user may read.
     */
    async listMachines(ns, selector) {
      try {
        return await this.mgmt('get', collectionPath(READ_API.machine, ns) + selector);
      } catch (e) {
        if (httpStatus(e) !== 403) {
          throw e;
        }
        const res = await this.request('get', `/v1/${ READ_API.machine.group }.${ READ_API.machine.resource }/${ ns }`);
        const items = (res?.data || []).filter((m) => m.metadata?.labels?.[CLUSTER_NAME_LABEL] === this.name);

        if (!items.length) {
          throw e;
        }

        return { items };
      }
    },

    /** Nodes and the Release of the workload cluster, through Rancher's cluster proxy. */
    async loadWorkload() {
      if (!this.rancherCluster) {
        return;
      }
      try {
        this.nodes = (await this.workload('get', '/api/v1/nodes'))?.items || [];
      } catch (e) {
        this.nodes = null;
      }
      try {
        const list = await this.workload('get', `/apis/${ RELEASE_API.group }/${ RELEASE_API.version }/${ RELEASE_API.resource }`);

        this.release = (list?.items || [])[0] || null;
        this.lastWorkloadRead = new Date().toISOString();
        this.releaseApi = true;
        this.releaseError = '';
        this.releaseDenied = '';
      } catch (e) {
        const status = httpStatus(e);

        if (status === 403) {
          this.releaseDenied = rightText(RELEASE_API, 'list');
        } else if (status === 404) {
          this.releaseApi = false;
          this.releaseError = this.t('elemental3.release.noLifecycleManager');
        } else {
          this.releaseError = errorText(e);
        }
      }
      // Snapshots change rarely: read once a minute, and with every refresh while a job of this page runs.
      // Not for an imported cluster (C56): snapshots and restore need its Cluster API objects
      if (!this.imported && (Date.now() - this.snapshotsRead > 60000 || this.snapshotJob?.state === 'running' || Object.values(this.snapshotDeleteStates).includes('running'))) {
        await this.loadSnapshots();
      }
      // So do the charts: once a minute, and with every refresh while their values are being applied
      if (Date.now() - this.helmChartsRead > 60000 || this.configuring) {
        await this.loadComponents();
      }
      // While not ready this is read with every refresh; once ready, once a minute
      if (!this.upgradeRunning && (!this.readiness || this.readiness.state !== 'ready' || Date.now() - this.readinessRead > 60000)) {
        await this.loadReadiness();
      }
    },

    /**
     * Reads what says whether Rancher is done with the imported cluster: Rancher's setting for the chart of
     * its upgrade controller (management side), and in the workload cluster the controller's Helm release,
     * its Deployment and the Plans in its namespace. undefined = could not be read, null = does not exist.
     */
    async loadReadiness() {
      const read = async(fn, pickValue) => {
        try {
          return pickValue(await fn());
        } catch (e) {
          return httpStatus(e) === 404 ? null : undefined;
        }
      };
      const ns = `namespaces/${ SUC_NAMESPACE }`;
      const [wantedChart, app, deployment, plans] = await Promise.all([
        read(() => this.request('get', `/v1/management.cattle.io.settings/${ SUC_CHART_SETTING }`), (r) => r?.value || r?.default || ''),
        read(() => this.workload('get', `/apis/catalog.cattle.io/v1/${ ns }/apps/${ SUC_NAME }`), (r) => r),
        read(() => this.workload('get', `/apis/apps/v1/${ ns }/deployments/${ SUC_NAME }`), (r) => r),
        read(() => this.workload('get', `/apis/upgrade.cattle.io/v1/${ ns }/plans`), (r) => r?.items || []),
      ]);

      this.readinessFacts = {
        // A plan list that does not exist as an API means the controller's CRD is not there yet
        wantedChart, app, deployment, plans: plans === null ? [] : plans
      };
      this.readinessRead = Date.now();
    },

    /** Snapshots RKE2 knows, and the snapshot Jobs this page started, both in the workload cluster. */
    async loadSnapshots() {
      this.snapshotsRead = Date.now();
      try {
        this.snapshots = (await this.workload('get', SNAPSHOT_FILES_PATH))?.items || [];
        this.snapshotsError = '';
        await this.keepSnapshotRecord();
      } catch (e) {
        this.snapshots = null;
        this.snapshotsError = httpStatus(e) === 403 ? this.t('elemental3.rights.missing', { right: 'list etcdsnapshotfiles.k3s.cattle.io' }) : errorText(e);
      }
      try {
        const jobs = await this.workload('get', `/apis/batch/v1/namespaces/${ SNAPSHOT_JOB_NAMESPACE }/jobs?labelSelector=${ encodeURIComponent(`${ SNAPSHOT_JOB_LABEL }=true`) }`);

        this.snapshotJobs = jobs?.items || [];
      } catch (e) {
        this.snapshotJobs = [];
      }
      try {
        const jobs = await this.workload('get', `/apis/batch/v1/namespaces/${ SNAPSHOT_JOB_NAMESPACE }/jobs?labelSelector=${ encodeURIComponent(`${ SNAPSHOT_DELETE_LABEL }=true`) }`);

        this.snapshotDeleteJobs = jobs?.items || [];
      } catch (e) {
        this.snapshotDeleteJobs = [];
      }
    },

    /**
     * Keeps the copy of the S3 rows on the Cluster object (management cluster) equal to what the cluster lists:
     * a merge patch of one annotation, with the user's own rights, only when the rows differ. Not while a
     * restore, an upgrade or a deletion runs: the list is not trustworthy then. A failure is shown, never thrown.
     */
    async keepSnapshotRecord() {
      if (this.canRecord !== true || !this.snapshots || !this.rancherReady || !this.cluster || this.cluster.metadata?.deletionTimestamp || this.activeRestore || this.upgradeRunning || !this.schedule.s3Config) {
        return;
      }
      // Only a release the Lifecycle Manager applied: that is what tells an upgrade in place from the release of the node image
      const release = appliedVersion(this.release) || '';

      if (!snapshotRecordStale(this.cluster, this.snapshotList, release)) {
        return;
      }
      try {
        const value = snapshotRecordValue(this.snapshotList, release, new Date().toISOString());

        this.cluster = await this.mgmt('patch', objectPath(API.cluster, this.namespace, this.name), { metadata: { annotations: { [SNAPSHOT_RECORD_ANNOTATION]: value } } }, 'application/merge-patch+json');
        this.recordError = '';
      } catch (e) {
        this.recordError = errorText(e);
      }
    },

    /** The HelmChart objects of the workload cluster: the charts of the release are among them. */
    async loadComponents() {
      this.helmChartsRead = Date.now();
      try {
        this.helmCharts = (await this.workload('get', HELM_CHARTS_PATH))?.items || [];
        this.helmChartsError = '';
      } catch (e) {
        this.helmCharts = null;
        this.helmChartsError = httpStatus(e) === 403 ? this.t('elemental3.rights.missing', { right: 'list helmcharts.helm.cattle.io' }) : errorText(e);
      }
    },

    async review(base, api, verb, name) {
      try {
        const r = await this.request('post', `${ base }${ ACCESS_REVIEW_PATH }`, accessReview(api, verb, this.namespace, name));

        return r?.status?.allowed === true;
      } catch (e) {
        return null;
      }
    },

    /** Asks the API server what the user may do, so that a control the user cannot use says so instead of failing. */
    async loadRights() {
      if (!this.cluster) {
        return;
      }
      // Asked for the cluster's own objects by name: rights may be granted per object
      const mdName = this.machineDeployments[0]?.metadata?.name;
      const cpName = this.cluster.spec?.controlPlaneRef?.name;
      const workerMachine = (this.machines || []).find((m) => !('cluster.x-k8s.io/control-plane' in (m.metadata?.labels || {})))?.metadata?.name;
      const [md, cp, del, rm, tpl, mhc, boot, restore, record] = await Promise.all([
        mdName ? this.review(MGMT_API, API.md, 'patch', mdName) : Promise.resolve(null),
        this.review(MGMT_API, API.controlPlane, 'patch', cpName),
        this.review(MGMT_API, API.cluster, 'delete', this.name),
        this.review(MGMT_API, READ_API.machine, 'delete', workerMachine),
        this.review(MGMT_API, API.infraMachine, 'create'),
        this.review(MGMT_API, MHC_API, 'create'),
        this.review(MGMT_API, API.bootstrap, 'create'),
        this.review(MGMT_API, RESTORE_API, 'create'),
        this.review(MGMT_API, API.cluster, 'patch', this.name),
      ]);

      this.canRestore = restore;
      this.canRecord = record;

      this.can = {
        scaleWorkers:      md === true,
        scaleControlPlane: cp === true,
        deleteCluster:     del === true,
        replaceMachine:    rm !== false,
        resizeWorkers:     md === true && tpl === true,
        healthCheck:       mhc === true,
        relabelWorkers:    md === true && boot === true,
      };
      const mark = (key, allowed, api, verb) => (allowed === false ? this.deny(key, api, verb) : this.allow(key));

      mark('scaleWorkers', md, API.md, 'patch');
      mark('scaleControlPlane', cp, API.controlPlane, 'patch');
      mark('deleteCluster', del, API.cluster, 'delete');
      mark('replaceMachine', rm, READ_API.machine, 'delete');
      // The snapshots were read before the rights were known
      await this.keepSnapshotRecord();
    },

    /**
     * Releases the picker lists: the release catalog of the management cluster when it is installed, readable
     * and not empty; otherwise what the page knew before it existed (readFallbackReleases).
     */
    async loadKnownReleases() {
      const res = await knownReleases(() => this.mgmt('get', CATALOG_PATH), () => this.readFallbackReleases());

      this.knownReleases = res.known;
      this.releasesFrom = res.from;
      this.catalogState = res.catalog;
      this.staleSources = res.staleSources;
    },

    /** Without a catalog: delivered node images, annotated Harvester images, other clusters. */
    async readFallbackReleases() {
      const known = [];
      const add = (ref, source) => {
        const r = parseManifestRef(ref);

        if (r) {
          known.push({ ...r, source });
        }
      };

      if (this.$store.getters['management/schemaFor'](NODE_IMAGE_TYPE)) {
        try {
          const nodeImages = await this.$store.dispatch('management/findAll', { type: NODE_IMAGE_TYPE });

          (nodeImages || []).forEach((n) => add(n.spec?.release?.manifest, 'nodeImage'));
        } catch (e) {}
      }

      const harvesters = (this.mgmtClusters || []).filter((c) => c.status?.provider === 'harvester').map((c) => c.id);
      const recorded = this.cluster?.metadata?.annotations?.[HARVESTER_CLUSTER_ANNOTATION];
      const harvesterId = harvesters.includes(recorded) ? recorded : (harvesters.length === 1 ? harvesters[0] : '');

      if (harvesterId) {
        try {
          const images = await this.request('get', `${ harvesterBase(harvesterId) }/harvesterhci.io.virtualmachineimages`);

          (images?.data || []).forEach((i) => add(i.metadata?.annotations?.[IMAGE_RELEASE_ANNOTATION], 'image'));
        } catch (e) {}
      }

      try {
        const clusters = await this.mgmt('get', collectionPath(API.cluster, this.namespace));

        (clusters?.items || []).forEach((c) => add(c.metadata?.annotations?.[RELEASE_ANNOTATION], 'cluster'));
      } catch (e) {}

      return known;
    },

    // ---- writes ----

    /** Scale: one merge patch of spec.replicas. Cluster API does the rest. */
    async scale(pool, delta) {
      const replicas = pool.desired + delta;

      if (replicas < pool.min || this.busy) {
        return;
      }
      const api = pool.kind === 'MachineDeployment' ? API.md : API.controlPlane;

      this.confirmScaleDown = '';
      this.busy = `scale:${ pool.key }`;
      this.actionError = '';
      try {
        if (this.classMade) {
          await this.patchTopology(scaleTopology(this.cluster, pool.role === 'worker' ? pool.topologyName : '', replicas));
        } else {
          await this.mgmt('patch', objectPath(api, this.namespace, pool.name), { spec: { replicas } }, 'application/merge-patch+json');
        }
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.pools.scaleFailed', { name: pool.name, error: errorText(e) }, true);
        if (httpStatus(e) === 403) {
          this.deny(pool.role === 'worker' ? 'scaleWorkers' : 'scaleControlPlane', api, 'patch');
        }
      }
      this.busy = '';
    },

    /**
     * Replace a worker machine: one DELETE of the Machine. Its MachineDeployment still wants the same
     * count, so Cluster API drains the node, removes the VM and creates a new machine.
     */
    async replaceMachine(name) {
      if (this.busy) {
        return;
      }
      this.confirmReplace = '';
      this.busy = `replace:${ name }`;
      this.actionError = '';
      try {
        await this.mgmt('delete', objectPath(READ_API.machine, this.namespace, name));
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.machines.replaceFailed', { name, error: errorText(e) }, true);
        if (httpStatus(e) === 403) {
          this.deny('replaceMachine', READ_API.machine, 'delete');
        }
      }
      this.busy = '';
    },

    openResize(pool) {
      this.resizing = pool.key;
      this.resizeTo = { ...pool.size };
    },

    resizeChanged(pool) {
      const to = { cpu: Number(this.resizeTo.cpu), memory: Number(this.resizeTo.memory) };

      return validSize(to) && (to.cpu !== pool.size.cpu || to.memory !== pool.size.memory);
    },

    /**
     * Another machine size for a worker pool: one new machine template (the current one with the new
     * size) and one patch that points the pool at it. Cluster API then replaces the pool's machines one
     * by one: a new machine first, then the old one is drained and deleted.
     */
    async resizePool(pool) {
      if (this.busy || !this.resizeChanged(pool)) {
        return;
      }
      const to = { cpu: Number(this.resizeTo.cpu), memory: Number(this.resizeTo.memory) };
      const template = resizedMachineTemplate(this.templates[pool.templateName], pool.name, to, Date.now().toString(36));

      this.busy = `resize:${ pool.key }`;
      this.actionError = '';
      try {
        if (this.classMade) {
          // The pool's own value of the size variable; the disk stays what the pool's template has
          await this.patchTopology(resizeTopology(this.cluster, pool.topologyName, to, parseInt(`${ pool.disk }`, 10) || 40));
        } else {
          await this.mgmt('post', collectionPath(API.infraMachine, this.namespace), template);
          await this.mgmt('patch', objectPath(API.md, this.namespace, pool.name), poolTemplatePatch(template.metadata.name), 'application/merge-patch+json');
        }
        this.resizing = '';
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.pools.resizeFailed', { name: pool.name, error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- automatic replacement ----

    minutesFor(pool) {
      const typed = this.replaceMinutes[pool.key];

      return typed === undefined || typed === '' ? DEFAULT_UNHEALTHY_MINUTES : Number(typed);
    },

    minutesValid(pool) {
      return validMinutes(this.minutesFor(pool));
    },

    /** Automatic replacement on: one MachineHealthCheck for the pool. */
    async enableAutoReplace(pool) {
      if (this.busy || !this.minutesValid(pool)) {
        return;
      }
      this.busy = `autoReplace:${ pool.key }`;
      this.actionError = '';
      try {
        if (this.classMade) {
          await this.patchTopology(autoReplaceTopology(this.cluster, pool.topologyName, true, this.minutesFor(pool)));
        } else {
          await this.mgmt('post', collectionPath(MHC_API, this.namespace), healthCheck(this.name, this.namespace, pool.name, this.minutesFor(pool)));
        }
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.autoReplace.failed', { name: pool.name, error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /** Automatic replacement off: the pool's MachineHealthCheck is deleted. Nothing happens to the machines. */
    async disableAutoReplace(pool) {
      if (this.busy || !pool.healthCheck) {
        return;
      }
      this.busy = `autoReplace:${ pool.key }`;
      this.actionError = '';
      try {
        if (this.classMade) {
          // The health check is the controller's object: deleted by hand it would come back
          await this.patchTopology(autoReplaceTopology(this.cluster, pool.topologyName, false));
        } else {
          await this.mgmt('delete', objectPath(MHC_API, this.namespace, pool.healthCheck.name));
        }
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.autoReplace.failed', { name: pool.name, error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- node labels ----

    openRelabel(pool) {
      this.relabeling = pool.key;
      this.labelsText = (pool.labels || []).join(', ');
    },

    typedLabels() {
      return parseLabels(this.labelsText);
    },

    labelErrors() {
      return this.typedLabels().errors.map((e) => this.t(`elemental3.labels.invalid.${ e.code }`, { entry: e.entry }, true));
    },

    labelsChanged(pool) {
      const typed = this.typedLabels();

      return !typed.errors.length && !sameLabels(typed.labels, pool.labels || []);
    },

    /**
     * Other node labels for a worker pool: one new bootstrap template (the current one with the labels
     * replaced) and one patch that points the pool at it. Cluster API then replaces the pool's machines
     * one by one; the new nodes register with the labels.
     */
    async relabelPool(pool) {
      if (this.busy || !this.labelsChanged(pool)) {
        return;
      }
      const template = relabelledBootstrapTemplate(this.bootstrapTemplates[pool.bootstrapName], pool.name, this.typedLabels().labels, Date.now().toString(36));

      this.busy = `relabel:${ pool.key }`;
      this.actionError = '';
      try {
        if (this.classMade) {
          await this.patchTopology(relabelTopology(this.cluster, pool.topologyName, this.typedLabels().labels));
        } else {
          await this.mgmt('post', collectionPath(API.bootstrap, this.namespace), template);
          await this.mgmt('patch', objectPath(API.md, this.namespace, pool.name), poolBootstrapPatch(template.metadata.name), 'application/merge-patch+json');
        }
        this.relabeling = '';
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.labels.failed', { name: pool.name, error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- certificates ----

    /** Why certificates cannot be rotated now, '' when they can. */
    rotateBlock() {
      if (!this.canRotate) {
        return this.t('elemental3.certificates.cannot');
      }
      if (this.upgradeRunning) {
        return this.t('elemental3.pools.notDuringUpgrade');
      }
      if (this.activeRestore) {
        return this.t('elemental3.restore.block.restoreRunning');
      }
      if (this.templatesBehind) {
        return this.t('elemental3.certificates.templatesBehind');
      }

      // Not `this.state`: in the script that name is the state of the page's fetch (Rancher's fetch mixin), not the computed value
      return clusterState(this.objects) === 'ready' ? '' : this.t('elemental3.certificates.notReady');
    },

    /**
     * Rotate certificates: one patch per pool object. Cluster API and the RKE2 provider replace the
     * machines one at a time; every new node gets new certificates when it joins.
     */
    async rotateCertificates() {
      if (this.busy || this.rotateBlock()) {
        return;
      }
      const patches = rotatePatches(this.rotateScope, this.controlPlane?.metadata?.name || '', this.workerPools.map((p) => p.name), rotationStamp());

      this.busy = 'rotate';
      this.actionError = '';
      try {
        if (this.classMade) {
          await this.patchTopology(rotateTopology(this.cluster, this.rotateScope, rotationStamp()));
        } else {
          for (const p of patches) {
            await this.mgmt('patch', objectPath(p.api, this.namespace, p.name), p.patch, 'application/merge-patch+json');
          }
        }
        this.confirmRotate = false;
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.certificates.failed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- kubeconfig ----

    /** Rancher's own kubeconfig for the imported cluster, as the cluster menu of Rancher's list gives it. */
    async downloadKubeconfig() {
      if (this.busy || !this.rancherCluster) {
        return;
      }
      this.busy = 'kubeconfig';
      this.actionError = '';
      try {
        await this.rancherCluster.downloadKubeConfig();
      } catch (e) {
        this.actionError = this.t('elemental3.access.kubeconfigFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- etcd snapshots ----

    openSchedule() {
      const s3 = this.schedule.s3Config;

      this.editingSchedule = true;
      this.scheduleTo = {
        cron:          this.schedule.cron,
        retention:     this.schedule.retention,
        s3:            !!s3,
        endpoint:      s3?.endpoint || '',
        bucket:        s3?.bucket || '',
        folder:        s3?.folder || '',
        region:        s3?.region || '',
        skipTlsVerify: s3 ? s3.skipTlsVerify : false,
        accessKey:     '',
        secretKey:     '',
        caPem:         '',
        removeCa:      false,
      };
    },

    /**
     * Schedule, retention and the S3 target: one patch of the control plane object (and before it one Secret
     * with the S3 keys, when they are given); the control plane machines are replaced one by one.
     */
    async saveSchedule() {
      if (this.busy || !this.scheduleChanged) {
        return;
      }
      this.busy = 'schedule';
      this.actionError = '';
      try {
        let s3;

        if (this.s3Changes) {
          s3 = null;
          if (this.typedS3) {
            const secret = s3Secret(this.name, this.namespace, this.cluster.metadata?.uid || '', this.scheduleTo.accessKey, this.scheduleTo.secretKey, Date.now().toString(36));

            await this.mgmt('post', collectionPath(API.secret, this.namespace), secret);
            s3 = {
              ...this.typedS3, secretName: secret.metadata.name, secretNamespace: this.namespace
            };
          }
        }
        // The CA certificate of the endpoint: a Secret of its own; undefined leaves the reference as it is
        let ca;

        if (this.caChanges && s3 !== null) {
          ca = null;
          if (this.caTyped) {
            const caSecret = s3CaSecret(this.name, this.namespace, this.cluster.metadata?.uid || '', this.caTyped, Date.now().toString(36));

            await this.mgmt('post', collectionPath(API.secret, this.namespace), caSecret);
            ca = { name: caSecret.metadata.name, namespace: this.namespace };
          }
        }
        if (this.classMade) {
          // The variable of the class; with it set, a patch of the RKE2ControlPlane would be put back by the controller
          await this.patchTopology(scheduleTopology(this.cluster, this.scheduleTo.cron, Number(this.scheduleTo.retention), s3, ca));
        } else {
          await this.mgmt('patch', objectPath(API.controlPlane, this.namespace, this.controlPlane.metadata.name), schedulePatch(this.scheduleTo.cron, Number(this.scheduleTo.retention), s3, ca), 'application/merge-patch+json');
        }
        this.editingSchedule = false;
        this.scheduleTo.accessKey = '';
        this.scheduleTo.secretKey = '';
        this.scheduleTo.caPem = '';
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.snapshots.scheduleFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /** Snapshot now: one Job in the workload cluster that calls the node's own rke2. */
    async snapshotNow() {
      if (this.busy || !this.rancherCluster) {
        return;
      }
      this.busy = 'snapshot';
      this.actionError = '';
      try {
        await this.workload('post', `/apis/batch/v1/namespaces/${ SNAPSHOT_JOB_NAMESPACE }/jobs`, snapshotJob(Date.now().toString(36)));
        await this.loadSnapshots();
      } catch (e) {
        this.actionError = this.t('elemental3.snapshots.nowFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /**
     * Delete a snapshot taken on request: one Job in the workload cluster that calls the node's own
     * `rke2 etcd-snapshot delete`, on the node that has the file. RKE2 removes the file and, when an S3
     * target is configured, the object in the bucket.
     */
    async deleteSnapshot(name) {
      const sn = this.deletableSnapshots[name];

      if (this.busy || !this.rancherCluster || !sn) {
        return;
      }
      // The node of the file may be gone (its machine was replaced): then any server node can delete the object
      const node = sn.onNode && (this.nodes || []).some((n) => n.metadata?.name === sn.node) ? sn.node : '';

      this.confirmSnapshotDelete = '';
      this.busy = 'snapshotDelete';
      this.actionError = '';
      try {
        await this.workload('post', `/apis/batch/v1/namespaces/${ SNAPSHOT_JOB_NAMESPACE }/jobs`, snapshotDeleteJob(name, node, Date.now().toString(36)));
        await this.loadSnapshots();
      } catch (e) {
        this.actionError = this.t('elemental3.snapshots.deleteFailed', { name, error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- restore from a snapshot ----

    snapshotKey(sn) {
      return `${ sn.node }/${ sn.name }/${ sn.location }`;
    },

    /** What a phase of the backend means; '' for a phase this page does not know */
    restorePhaseText(phase, rebuilding) {
      if (rebuilding) {
        return REBUILD_PHASES.includes(phase) ? this.t(`elemental3.restore.rebuildPhase.${ phase }`, {}, true) : '';
      }

      return RESTORE_PHASES.includes(phase) ? this.t(`elemental3.restore.phase.${ phase }`, {}, true) : '';
    },

    /** "object in the S3 bucket" / "file on a control plane node" */
    restoreSourceText(r) {
      return this.t(`elemental3.restore.source.${ r.source === 's3' ? 's3' : 'local' }`);
    },

    /** The small print under the progress: sentences joined by one space each */
    restoreSmallPrint(r) {
      return [
        this.t('elemental3.restore.runningNote', {
          name: r.name, requested: this.short(r.requested), elapsed: this.restoreElapsed
        }),
        r.started ? this.t(r.rebuilding ? 'elemental3.restore.rebuildAskedAt' : 'elemental3.restore.stoppedAt', { time: this.short(r.started) }) : '',
        r.agents.length ? this.t('elemental3.restore.agents', { count: r.agents.length }) : '',
      ].map((x) => `${ x }`.trim()).filter((x) => !!x).join(' ');
    },

    // ---- rebuild after the loss of every control plane machine ----

    openLost(name) {
      this.confirmLost = `${ name || '' }`.trim();
      this.restoreTyped = '';
    },

    closeLost() {
      this.confirmLost = '';
      this.restoreTyped = '';
    },

    /**
     * Rebuild: the same ONE EtcdRestore object, for an object in the S3 bucket and with the statement that the
     * control plane is lost. Everything is read again right before: the path does not exist while one control
     * plane machine is healthy.
     */
    async startLostRestore() {
      const sn = this.lostCandidate;

      if (this.busy || !sn || !this.restoreConfirmed) {
        return;
      }
      this.busy = 'restore';
      this.actionError = '';
      try {
        await this.load();
        if (this.lostBlock) {
          this.actionError = this.t('elemental3.restore.failedToStart', { error: this.lostBlockText || this.t(`elemental3.restore.lost.block.${ this.lostBlock }`, {}, true) }, true);
          this.closeLost();
        } else {
          await this.mgmt('post', collectionPath(RESTORE_API, this.namespace), restoreRequest(this.name, this.namespace, { name: sn.name, s3: true }, Date.now().toString(36), true));
          this.closeLost();
          await this.loadRestores();
        }
      } catch (e) {
        const status = httpStatus(e);

        if (status === 403 || status === 404) {
          this.canRestore = status === 403 ? false : this.canRestore;
          this.restoreApi = status === 404 ? 'absent' : this.restoreApi;
        }
        this.actionError = this.t('elemental3.restore.failedToStart', { error: errorText(e) }, true);
      } finally {
        this.busy = '';
      }
    },

    restoreRoleText(role) {
      return ['init', 'joiner'].includes(role) ? this.t(`elemental3.restore.roles.${ role }`) : role;
    },

    /** One cell of the list of restores: the phase, and for a failure the backend's message */
    historyText(r) {
      const phase = r.phase || this.t('elemental3.restore.phase.requested');

      return r.state === 'failed' ? `${ phase }: ${ r.message }` : phase;
    },

    restoreDuration(r) {
      return durationText(secondsBetween(r.requested, r.completed));
    },

    /** Why the Restore button of a row is disabled, as a sentence; '' when it is not */
    restoreRowText(sn) {
      const row = this.restoreRowBlocks[this.snapshotKey(sn)];

      if (row) {
        return this.t(`elemental3.restore.row.${ row }`, { node: sn.node, time: this.short(this.upgradedAt) }, true);
      }

      return this.restoreBlockText;
    },

    openRestore(sn) {
      this.confirmRestore = this.snapshotKey(sn);
      this.restoreTyped = '';
      this.confirmSnapshotDelete = '';
    },

    closeRestore() {
      this.confirmRestore = '';
      this.restoreTyped = '';
    },

    /**
     * Restore: one EtcdRestore object in the cluster's namespace on the management cluster. The controller
     * there does everything else. Before it is written the restore objects are read again, so that a restore
     * somebody else started a moment ago is seen.
     */
    async startRestore() {
      const sn = this.restoreCandidate;

      if (this.busy || !sn || !this.restoreConfirmed) {
        return;
      }
      this.busy = 'restore';
      this.actionError = '';
      try {
        await this.loadRestores();
        if (this.restoreBlock || this.restoreRowBlocks[this.snapshotKey(sn)]) {
          this.actionError = this.t('elemental3.restore.failedToStart', { error: this.restoreRowText(sn) }, true);
        } else {
          await this.mgmt('post', collectionPath(RESTORE_API, this.namespace), restoreRequest(this.name, this.namespace, sn, Date.now().toString(36)));
          this.closeRestore();
          await this.loadRestores();
        }
      } catch (e) {
        const status = httpStatus(e);

        if (status === 403 || status === 404) {
          // The right or the controller went away since the page asked: say that, not the raw answer
          this.canRestore = status === 403 ? false : this.canRestore;
          this.restoreApi = status === 404 ? 'absent' : this.restoreApi;
          this.actionError = this.t('elemental3.restore.failedToStart', { error: this.restoreBlockText }, true);
        } else {
          this.actionError = this.t('elemental3.restore.failedToStart', { error: errorText(e) }, true);
        }
      }
      this.busy = '';
    },

    /**
     * Withdraw a request the controller never answered: the object is deleted. Offered only while the object has
     * no status at all, so nothing on the cluster has been changed by it.
     */
    async withdrawRestore() {
      const r = this.activeRestore;

      if (this.busy || !r || r.state !== 'requested') {
        return;
      }
      this.busy = 'restore';
      this.actionError = '';
      try {
        await this.mgmt('delete', objectPath(RESTORE_API, this.namespace, r.name));
        await this.loadRestores();
      } catch (e) {
        this.actionError = this.t('elemental3.restore.withdrawFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    // ---- values of the charts of the release ----

    /** Text typed into a chart's row: that chart is now the one being changed; the dry run follows when typing stops */
    typeValues(component, text) {
      if (this.valuesChart !== component.chart) {
        this.valuesChart = component.chart;
        this.valuesEffective = false;
      }
      this.valuesText = text;
      this.valuesDryRun = '';
      this.valuesCheckedText = null;
      clearTimeout(this.valuesTimer);
      this.valuesTimer = setTimeout(() => this.checkValues(), VALUES_CHECK_DELAY_MS);
    },

    closeValues() {
      clearTimeout(this.valuesTimer);
      this.valuesTimer = null;
      this.valuesChart = '';
      this.valuesText = '';
      this.valuesDryRun = '';
      this.valuesCheckedText = null;
      this.valuesChecking = false;
    },

    /**
     * C67: a correction after a failed upgrade that the cluster refuses, said plainly: the Lifecycle Manager's reason and,
     * when its version is known to be older than the one that takes such a correction, that version.
     */
    correctionRefused(error) {
      const text = this.t('elemental3.components.correction.refused', { error: refusalReason(error) }, true);

      return lcmReportsChartFailure(this.lcmChartVersion) === 'no' ? `${ text } ${ this.t('elemental3.components.correction.oldLcm', { lcm: this.lcmChartVersion, needed: CHART_REPORT_LCM }, true) }` : text;
    },

    valuesPatch(dryRun) {
      const r = this.release;
      const path = `/apis/${ RELEASE_API.group }/${ RELEASE_API.version }/namespaces/${ r.metadata.namespace }/${ RELEASE_API.resource }/${ r.metadata.name }${ dryRun ? '?dryRun=All' : '' }`;

      return this.workload('patch', path, componentConfigPatch(r, this.valuesChart, this.typedValues.values), 'application/merge-patch+json');
    },

    /**
     * The review, made by itself: the API server and the Lifecycle Manager's admission webhook judge the typed change
     * without storing it (a Lifecycle Manager that takes other values only with a new version refuses here). The
     * verdict belongs to the text it judged; a later keystroke makes it void (valuesApplyState).
     */
    async checkValues() {
      this.valuesTimer = null;
      if (!this.valuesChanged || this.configureBlock) {
        return;
      }
      const text = this.valuesText;

      this.valuesChecking = true;
      let refusal = '';

      try {
        await this.valuesPatch(true);
      } catch (e) {
        refusal = errorText(e);
      }
      this.valuesChecking = false;
      if (text === this.valuesText) {
        this.valuesDryRun = refusal;
        this.valuesCheckedText = text;
      }
    },

    /** The change: one patch of the Release. The Lifecycle Manager upgrades the chart; no node is visited. */
    async applyValues() {
      if (this.busy || this.valuesState !== 'ready' || this.configureBlock) {
        return;
      }
      this.busy = 'values';
      this.actionError = '';
      try {
        this.release = await this.valuesPatch(false);
        this.closeValues();
        await this.loadWorkload();
        await this.loadComponents();
      } catch (e) {
        this.actionError = this.chartFix && this.chartFix.upgrade && isWebhookRefusal(errorText(e)) ? this.correctionRefused(errorText(e)) : this.t('elemental3.components.applyFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    releasePath(release) {
      return releaseCollection(release);
    },

    // C63: the request is built by lib/upgrade.ts, which the batch upgrade of the cluster list uses as well
    writeRelease(dryRun) {
      const w = releaseWrite({
        clusterName: this.name, target: this.target, existing: this.release, rollout: this.rollout, classMade: this.classMade, replace: this.replaceMachines, dryRun
      });

      return this.workload(w.method, w.path, w.body, w.contentType);
    },

    /** Pre-flight: the API server and the Lifecycle Manager's admission webhook judge the object without storing it. */
    async dryRunRelease() {
      const key = this.targetText;

      if (!this.rancherCluster || !this.target) {
        return;
      }
      let result = '';

      try {
        await this.writeRelease(true);
      } catch (e) {
        // The webhook's refusal is HTTP 403 too: it is the cluster's answer, not a missing right (0.7.9)
        result = refusalReason(errorText(e));
        if (isMissingRight(httpStatus(e), errorText(e))) {
          this.releaseDenied = rightText(RELEASE_API, this.release ? 'patch' : 'create');
        }
      }
      if (key === this.targetText) {
        this.dryRunError = result;
        this.dryRunFor = key;
      }
    },

    /** The upgrade: one Release object. */
    async startUpgrade() {
      if (!this.canUpgrade) {
        return;
      }
      const byReplacement = this.classMade && this.replaceMachines;
      // Taken before anything is written: the plan is computed from what is on the page now
      const patch = byReplacement ? this.replace.patch : null;

      if (byReplacement && !patch) {
        return;
      }
      this.busy = 'upgrade';
      this.actionError = '';
      if (byReplacement) {
        // A Lifecycle Manager that does not know the strategy would not refuse the Release: the API server drops
        // the field it does not know, and the nodes would be upgraded in place WHILE Cluster API replaces them.
        // So the cluster is asked first, without storing anything, and must answer with the strategy in place.
        try {
          if (releaseStrategy(await this.writeRelease(true)) !== 'Replace') {
            throw new Error(this.t('elemental3.replaceUpgrade.strategyUnknown'));
          }
        } catch (e) {
          this.actionError = this.t('elemental3.release.upgradeFailed', { error: refusalReason(errorText(e)) }, true);
          this.busy = '';

          return;
        }
      }
      try {
        // The Release first, always: with the strategy Replace in the cluster no upgrade plan of an older
        // release can take a new machine and put the older release on it
        this.release = await this.writeRelease(false);
      } catch (e) {
        this.actionError = this.t('elemental3.release.upgradeFailed', { error: refusalReason(errorText(e)) }, true);
        this.busy = '';

        return;
      }
      if (byReplacement) {
        try {
          // Then the one change of the Cluster: Kubernetes version and node image together
          await this.patchTopology(patch);
          await this.load();
        } catch (e) {
          this.actionError = this.t('elemental3.replaceUpgrade.clusterFailed', { error: errorText(e) }, true);
        }
        this.replaceMachines = false;
      }
      this.targetKey = '';
      try {
        await this.loadWorkload();
      } catch (e) {
        this.actionError = this.actionError || this.t('elemental3.release.upgradeFailed', { error: refusalReason(errorText(e)) }, true);
      }
      this.busy = '';
    },

    /**
     * A cluster created from a node image has no Release: the Lifecycle Manager has nothing to report and the
     * page shows the release as unknown. One Release naming what the cluster was created from records it. With
     * Lifecycle Manager 0.3.1-e3p.10 no node is visited for that; an older one visits every node once (cordon,
     * pull of the OS image, no reboot), which the text beside the button says.
     */
    async recordInstalled() {
      if (this.busy || !this.canRecordInstalled) {
        return;
      }
      this.busy = 'record';
      this.actionError = '';
      try {
        const obj = buildRelease(this.name, this.createdFrom);

        this.release = await this.workload('post', this.releasePath(obj), obj);
        await this.loadWorkload();
      } catch (e) {
        this.actionError = this.t('elemental3.release.upgradeFailed', { error: refusalReason(errorText(e)) }, true);
      }
      this.busy = '';
    },

    /** The Harvester the cluster's machines are on, as the create form recorded it; '' when not known */
    harvesterId() {
      const harvesters = (this.mgmtClusters || []).filter((c) => c.status?.provider === 'harvester').map((c) => c.id);
      const recorded = this.cluster?.metadata?.annotations?.[HARVESTER_CLUSTER_ANNOTATION];

      return harvesters.includes(recorded) ? recorded : (harvesters.length === 1 ? harvesters[0] : '');
    },

    /** Reads the disk images of the cluster's Harvester once per applied release (for nodeImage) */
    async loadNodeImages(again = false) {
      // An imported cluster has no machine templates to give a node image (C56)
      if (this.imported) {
        return;
      }
      // For an upgrade by replacement the images are read on request, whatever release is applied
      const key = again ? `again:${ Date.now() }` : (this.appliedRef ? `${ this.appliedRef.registry }:${ this.appliedRef.version }` : '');
      const id = this.harvesterId();

      if (!key || !id || key === this.harvesterImagesFor) {
        return;
      }
      this.harvesterImagesFor = key;
      try {
        this.harvesterImages = (await this.request('get', `${ harvesterBase(id) }/harvesterhci.io.virtualmachineimages`))?.data || [];
      } catch (e) {
        this.harvesterImages = null;
      }
    },

    /**
     * New machines start at the cluster's release: the image name inside the existing worker machine template is
     * replaced by the node image of the applied release. One JSON patch per template, each with a test of the
     * value that was read. No machine is replaced by this; the control plane template is not touched.
     */
    async useNodeImage() {
      const plan = this.nodeImage;

      if (this.busy || plan.state !== 'ready') {
        return;
      }
      this.busy = 'nodeImage';
      this.actionError = '';
      try {
        for (const e of plan.edits.filter((x) => x.state === 'stale' && !!x.patch)) {
          await this.mgmt('patch', objectPath(API.infraMachine, this.namespace, e.templateName), e.patch, 'application/json-patch+json');
        }
        this.nodeImageDone = `${ plan.release } · ${ plan.image.name }`;
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.nodeImage.failed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /** Options taken over from the Release and not on screen are lowered to what the cluster has now */
    fitInheritedRollout() {
      if (this.showRollout) {
        return;
      }
      const fitted = fitRollout(this.rollout, this.nodeCounts.cp, this.nodeCounts.workers);

      if (fitted.lowered.length) {
        this.rolloutLowered = [...this.rolloutLowered.filter((l) => !fitted.lowered.some((n) => n.field === l.field)), ...fitted.lowered];
        this.rollout = fitted.rollout;
      }
    },

    /**
     * Give up an upgrade the Lifecycle Manager's checks hold before its start: the applied release is set again
     * (one merge patch), or the cluster's first Release is deleted. Nothing was changed on the cluster.
     */
    async giveUpUpgrade() {
      const plan = this.giveUpPlan;

      if (this.busy || !this.release || !plan.how) {
        return;
      }
      this.busy = 'giveUp';
      this.actionError = '';
      try {
        const r = this.release;
        const path = `${ this.releasePath(r) }/${ r.metadata.name }`;

        if (plan.how === 'delete') {
          await this.workload('delete', path);
          this.release = null;
        } else {
          this.release = await this.workload('patch', path, plan.patch, 'application/merge-patch+json');
        }
        this.giveUpAsk = false;
        await this.loadWorkload();
      } catch (e) {
        this.actionError = this.t('elemental3.giveUp.failed', { error: refusalReason(errorText(e)) }, true);
      }
      this.busy = '';
    },

    /**
     * Retry after the Lifecycle Manager gave up (J-UPGRADE-06): one annotation on the Release. No version
     * changes and no new upgrade starts; the Lifecycle Manager starts its three retries of the failed node again.
     * The same write tries a node again after a trial fallback (C58), and gives a node that kept the Kubernetes phase
     * waiting longer than its limit the full limit again (C72; Lifecycle Manager 0.3.1-e3p.39, C71).
     */
    async retryUpgrade() {
      if (this.busy || !this.release) {
        return;
      }
      this.busy = 'retry';
      this.actionError = '';
      try {
        const r = this.release;

        this.release = await this.workload('patch', `${ this.releasePath(r) }/${ r.metadata.name }`, retryPatch(), 'application/merge-patch+json');
        await this.loadWorkload();
      } catch (e) {
        this.actionError = this.t('elemental3.failure.retryFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /** Whether a control plane machine may be replaced now, and why not (lib/manage.ts, controlPlaneReplaceGuard) */
    cpReplace(name) {
      return controlPlaneReplaceGuard(this.machines, this.controlPlane, name);
    },

    /**
     * The cluster is gone: delete the identity the create form made for it (one Rancher Kubeconfig object, which takes
     * its token with it), after reading it back and checking it is that identity (lib/credential.ts, identityCleanup).
     * Runs once; a failure is said on the page with what is left, never retried in a loop.
     */
    async removeIdentity() {
      const id = this.identityPending;

      this.identityPending = null;
      // A name that is not a Kubeconfig's is not even read
      let plan = identityCleanup(id, null);

      if (plan.skip !== 'notRecorded') {
        let current = null;

        try {
          current = await this.request('get', `${ KUBECONFIG_COLLECTION }/${ id.kubeconfig }`);
        } catch (e) {
          current = null;
        }
        try {
          plan = identityCleanup(id, current);
        } catch (e) {
          plan = { skip: 'notTheFormsIdentity', name: id.kubeconfig };
        }
      }
      if (plan.url) {
        try {
          await this.request('delete', plan.url);
          this.identityColor = 'success';
          this.identityNote = this.t('elemental3.detail.identityDeleted', { name: plan.name }, true);
        } catch (e) {
          this.identityColor = 'warning';
          this.identityNote = this.t('elemental3.detail.identityLeft', {
            name: plan.name, time: this.short(id.expiresAt) || '?', error: errorText(e)
          }, true);
        }

        return;
      }
      this.identityColor = plan.skip === 'gone' ? 'info' : 'warning';
      this.identityNote = this.t(`elemental3.detail.identitySkip.${ plan.skip }`, { name: plan.name, time: this.short(id.expiresAt) || '?' }, true);
    },

    /**
     * Delete, confirmed. The writes are exactly those of deleteCalls (lib/request.ts): LoadBalancer Services of the
     * cluster first (with Harvester as its cloud provider), then the Cluster, then the cloud provider's service
     * account on Harvester. Nothing here touches a Rancher token or the user's session. When the Cluster is gone, the
     * identity the form made for it is deleted on its own (removeIdentity, 0.7.18).
     */
    async deleteCluster() {
      this.busy = 'delete';
      this.actionError = '';
      try {
        const cloudProvider = this.controlPlane?.spec?.serverConfig?.cloudProviderName === 'harvester';
        const workloadClusterId = cloudProvider && this.rancherReady ? this.rancherCluster?.id || '' : '';
        let services = [];

        if (workloadClusterId) {
          try {
            services = (await this.request('get', `/k8s/clusters/${ workloadClusterId }/api/v1/services`))?.items || [];
          } catch (e) {
            services = [];
          }
        }
        // Read before the delete: the objects that record the identity go with the cluster
        const recorded = recordedIdentity(this.classMade ? this.cluster : this.infra);
        const identity = recorded.kubeconfig ? {
          kubeconfig: recorded.kubeconfig, token: recorded.token?.name || '', harvesterClusterId: this.harvesterId(), expiresAt: recorded.expiresAt
        } : null;
        const calls = deleteCalls({
          clusterPath:        `${ MGMT_API }${ objectPath(API.cluster, this.namespace, this.name) }`,
          cloudProvider,
          workloadClusterId,
          services,
          harvesterClusterId: this.harvesterId(),
          vmNamespace:        this.infra?.spec?.targetNamespace,
          clusterName:        this.name,
        });
        const notes = [];
        const lbs = calls.filter((c) => c.what === 'service');

        for (const c of lbs) {
          try {
            await this.request('delete', c.url);
          } catch (e) {
            notes.push(this.t('elemental3.detail.serviceLeft', { url: c.url.split('/namespaces/')[1], error: errorText(e) }, true));
          }
        }
        // The cloud provider removes a Service's load balancer on Harvester before the Service goes: wait for that, briefly
        for (let i = 0; lbs.length && i < 30; i++) {
          let left = lbs.length;

          try {
            const now = (await this.request('get', `/k8s/clusters/${ workloadClusterId }/api/v1/services`))?.items || [];

            left = lbs.filter((c) => now.some((sv) => c.url.endsWith(`/namespaces/${ sv.metadata?.namespace }/services/${ sv.metadata?.name }`))).length;
          } catch (e) {
            break;
          }
          if (!left) {
            break;
          }
          if (i === 29) {
            notes.push(this.t('elemental3.detail.loadBalancersMayStay', { count: left }, true));
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        for (const c of calls.filter((x) => x.what !== 'service')) {
          try {
            await this.request('delete', c.url);
          } catch (e) {
            if (!c.bestEffort) {
              throw e;
            }
            notes.push(this.t('elemental3.detail.cloudAccountLeft', {
              name: this.name, namespace: this.infra?.spec?.targetNamespace, error: errorText(e)
            }, true));
          }
        }
        if (notes.length) {
          this.actionError = notes.join(' ');
        }
        // Not now: Cluster API still needs the identity to remove the machines and the load balancer on Harvester.
        // load() deletes it once the Cluster is gone (404), if this page is still open then.
        this.identityPending = identity;
        if (identity) {
          this.identityColor = 'info';
          this.identityNote = this.t('elemental3.detail.identityPending', { name: identity.kubeconfig, time: this.short(identity.expiresAt) || '?' }, true);
        }
        this.confirmDelete = false;
        await this.load();
      } catch (e) {
        this.actionError = this.t('elemental3.detail.deleteFailed', { error: errorText(e) }, true);
      }
      this.busy = '';
    },

    /** The label of a check the Lifecycle Manager made; its own name when this extension has no text for it (L50 finding 7) */
    checkLabel(name) {
      const text = this.t(`elemental3.clusterPreflight.check.${ name }`, {}, true);

      return typeof text === 'string' && !text.startsWith('%') ? text : `${ name }:`;
    },

    stateColor(state) {
      return {
        done: 'bg-success', ready: 'bg-success', applied: 'bg-success', succeeded: 'bg-success', ok: 'bg-success', active: 'bg-info', running: 'bg-info', requested: 'bg-info', provisioning: 'bg-info', upgrading: 'bg-info', configuring: 'bg-info', restoring: 'bg-warning', unreachable: 'bg-error', inProgress: 'bg-info', pending: 'bg-info', error: 'bg-error', failed: 'bg-error', deleting: 'bg-warning'
      }[state] || 'bg-darker';
    },

    checkIcon(passed) {
      return passed === true ? 'icon-checkmark text-success' : (passed === false ? 'icon-error text-error' : 'icon-info text-muted');
    },

    versionsText(list) {
      if (!list || !list.length) {
        return '';
      }

      return list.length === 1 ? list[0].version : list.map((r) => this.t('elemental3.versions.onNodes', { version: r.version, count: r.nodes })).join(', ');
    },

    sizeOf(bytes) {
      return sizeText(bytes);
    },

    short(ts) {
      return ts ? `${ ts }`.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '';
    },
  },
};
</script>

<template>
  <Loading v-if="$fetchState.pending" />
  <div
    v-else
    class="elemental3-detail"
    data-testid="elemental3-detail"
  >
    <header class="e3-header">
      <div>
        <div class="text-muted">
          <router-link
            :to="listRoute"
            data-testid="elemental3-detail-back"
          >
            {{ t('elemental3.nav') }}
          </router-link>
          / {{ imported ? t('elemental3.imported.where') : namespace }}
        </div>
        <h1 class="mb-5">
          {{ displayName }}
          <span
            v-if="cluster || (imported && rancherCluster)"
            class="badge-state"
            :class="stateColor(state)"
            data-testid="elemental3-detail-state"
          >{{ t(`elemental3.state.${ state }`) }}</span>
        </h1>
        <div
          v-if="cluster || (imported && rancherCluster)"
          class="text-muted"
        >
          <template v-if="!imported">
            {{ t('elemental3.detail.endpoint') }}: <span data-testid="elemental3-detail-endpoint">{{ endpoint || t('elemental3.detail.endpointPending') }}</span>
          </template>
          <span
            v-else
            data-testid="elemental3-detail-imported"
          >{{ t('elemental3.imported.badge') }}</span>
          <template v-if="currentRelease && !releaseUnreadable">
            &nbsp;·&nbsp; {{ t('elemental3.release.title') }}: <span data-testid="elemental3-detail-release">{{ currentRelease.version }}</span>
          </template>
          <template v-if="runningText">
            &nbsp;·&nbsp; {{ t('elemental3.fields.kubernetesVersion') }}: <span
              data-testid="elemental3-detail-kubernetes"
              data-source="nodes"
            >{{ runningText }}</span>
          </template>
          <template v-else-if="declaredVersion">
            &nbsp;·&nbsp; {{ t('elemental3.fields.kubernetesVersion') }}: <span
              data-testid="elemental3-detail-kubernetes"
              data-source="declared"
            >{{ t('elemental3.versions.declaredOnly', { version: declaredVersion }) }}</span>
          </template>
          <template v-if="lastRefresh">
            &nbsp;·&nbsp; {{ t('elemental3.detail.refreshed', { time: short(lastRefresh) }) }}
          </template>
        </div>
      </div>
      <div
        v-if="cluster || (imported && rancherCluster)"
        class="e3-actions"
      >
        <router-link
          v-if="explorerRoute && rancherReady"
          :to="explorerRoute"
          class="btn role-secondary"
          data-testid="elemental3-detail-explore"
        >
          {{ t('elemental3.detail.explore') }}
        </router-link>
        <template v-if="rancherCluster && rancherReady">
          <button
            type="button"
            class="btn role-secondary"
            :disabled="!!busy"
            data-testid="elemental3-detail-kubeconfig"
            @click="downloadKubeconfig"
          >
            {{ t('elemental3.access.kubeconfig') }}
          </button>
          <router-link
            :to="membersRoute"
            class="btn role-secondary"
            data-testid="elemental3-detail-members"
          >
            {{ t('elemental3.access.members') }}
          </router-link>
          <router-link
            :to="projectsRoute"
            class="btn role-secondary"
            data-testid="elemental3-detail-projects"
          >
            {{ t('elemental3.access.projects') }}
          </router-link>
        </template>
        <button
          v-if="sections.rotate"
          type="button"
          class="btn role-secondary"
          :disabled="!!rotateBlock() || !!busy || confirmRotate"
          :title="rotateBlock()"
          data-testid="elemental3-detail-rotate"
          @click="confirmRotate = true"
        >
          {{ t('elemental3.certificates.rotate') }}
        </button>
        <button
          v-if="sections.delete && !confirmDelete"
          type="button"
          class="btn role-secondary"
          :disabled="!can.deleteCluster || !!cluster.metadata.deletionTimestamp"
          :title="can.deleteCluster ? '' : t('elemental3.rights.missing', { right: denied.deleteCluster || '' })"
          data-testid="elemental3-detail-delete"
          @click="confirmDelete = true"
        >
          {{ t('elemental3.detail.delete') }}
        </button>
        <template v-else-if="sections.delete">
          <span class="text-error">{{ t('elemental3.detail.deleteConfirm', { name }) }}</span>
          <button
            type="button"
            class="btn bg-error"
            :disabled="busy === 'delete'"
            data-testid="elemental3-detail-delete-confirm"
            @click="deleteCluster"
          >
            {{ t('elemental3.detail.delete') }}
          </button>
          <button
            type="button"
            class="btn role-secondary"
            @click="confirmDelete = false"
          >
            {{ t('generic.cancel') }}
          </button>
        </template>
      </div>
    </header>

    <Banner
      v-if="notFound"
      color="warning"
      data-testid="elemental3-detail-not-found"
      :label="imported ? t('elemental3.imported.notFound', { name }) : t('elemental3.detail.notFound', { name, namespace })"
    />
    <Banner
      v-if="loadError"
      color="error"
      :label="loadError"
    />
    <Banner
      v-if="actionError"
      color="error"
      data-testid="elemental3-detail-action-error"
      :label="actionError"
    />
    <Banner
      v-if="identityNote"
      :color="identityColor"
      data-testid="elemental3-detail-identity"
      :label="identityNote"
    />

    <template v-if="cluster || (imported && rancherCluster)">
      <!-- C56: an imported cluster has no Cluster API objects; what needs them is left out, and the page says so -->
      <Banner
        v-if="imported"
        color="info"
        data-testid="elemental3-imported-note"
        :data-state="importedPage"
        :label="t('elemental3.imported.note')"
      />
      <Banner
        v-if="importedPage === 'notReady'"
        color="info"
        data-testid="elemental3-imported-not-ready"
        :label="t('elemental3.imported.notReady')"
      />
      <Banner
        v-if="importedPage === 'notElemental3'"
        color="warning"
        data-testid="elemental3-imported-not-elemental3"
        :label="t('elemental3.imported.notElemental3')"
      />
      <template v-if="!imported">
        <div
          v-if="credential && ['expiring', 'expired'].includes(credential.state)"
          class="mb-10"
          data-testid="elemental3-credential"
          :data-state="credential.state"
        >
          <Banner
            :color="credential.state === 'expired' ? 'error' : 'warning'"
            :label="t(`elemental3.credential.${ credential.state }`, { time: short(credential.expiresAt), days: credential.daysLeft, token: credential.tokenName }, true)"
          />
          <button
            type="button"
            class="btn btn-sm role-secondary"
            :disabled="!!busy"
            data-testid="elemental3-credential-renew"
            @click="renewCredential"
          >
            {{ t('elemental3.credential.renew') }}
          </button>
        </div>
        <div
          v-else-if="credential"
          class="text-muted e3-small mb-10"
          data-testid="elemental3-credential"
          :data-state="credential.state"
        >
          {{ t(`elemental3.credential.${ credential.state }${ credential.state === 'unknown' ? `.${ credential.unknownBecause }` : '' }`, { time: short(credential.expiresAt), days: credential.daysLeft, token: credential.tokenName }, true) }}
          <a
            href="#"
            data-testid="elemental3-credential-renew"
            @click.prevent="renewCredential"
          >{{ t('elemental3.credential.renew') }}</a>
        </div>
        <Banner
          v-if="credentialNote"
          color="warning"
          data-testid="elemental3-credential-note"
          :label="credentialNote"
        />
        <Banner
          v-if="cluster.metadata.deletionTimestamp"
          color="warning"
          data-testid="elemental3-detail-deleting"
          :label="t('elemental3.detail.deleting')"
        />
        <Banner
          v-if="activeRestore"
          color="warning"
          data-testid="elemental3-detail-restoring"
          :label="t(activeRestore.rebuilding ? 'elemental3.restore.pageBannerRebuild' : 'elemental3.restore.pageBanner', { snapshot: activeRestore.snapshot, phase: activeRestore.phase || t('elemental3.restore.phase.requested') })"
        />
        <Banner
          v-else-if="controlPlaneLost && !rancherReady"
          color="error"
          data-testid="elemental3-detail-control-plane-lost"
          :label="t('elemental3.restore.lost.pageBanner', { healthy: controlPlaneHealth.healthy, total: controlPlaneHealth.total })"
        />
        <Banner
          v-for="(p, i) in problemList"
          :key="`problem-${ i }`"
          :color="p.blocking ? 'error' : 'warning'"
          data-testid="elemental3-detail-problem"
          :data-blocking="`${ p.blocking }`"
        >
          <span><b>{{ p.kind }} {{ p.name }}</b> · {{ p.type }}<template v-if="p.reason"> ({{ p.reason }})</template>: {{ p.message }}<template v-if="p.stalledMinutes"> — {{ t('elemental3.detail.stalled', { minutes: p.stalledMinutes }) }}</template><template v-if="!p.blocking"> — {{ t('elemental3.detail.notBlocking') }}</template></span>
        </Banner>
        <Banner
          v-if="deniedList.length"
          color="warning"
          data-testid="elemental3-detail-denied"
        >
          <div>
            <p>{{ t('elemental3.rights.title') }}</p>
            <ul class="mb-0">
              <li
                v-for="(d, i) in deniedList"
                :key="i"
              >
                {{ d }}
              </li>
            </ul>
          </div>
        </Banner>

        <!-- Certificates: the request, and how far the replacement of the machines is -->
        <section
          v-if="confirmRotate"
          class="e3-panel"
          data-testid="elemental3-rotate-form"
        >
          <h3>{{ t('elemental3.certificates.rotate') }}</h3>
          <p>{{ t('elemental3.certificates.note') }}</p>
          <Banner
            v-if="snapshotsOnNodes && rotateScope !== 'workers'"
            color="warning"
            data-testid="elemental3-rotate-snapshots-warning"
            :label="t('elemental3.snapshots.lostWithMachines', { count: snapshotsOnNodes })"
          />
          <p
            v-if="certificateAge"
            data-testid="elemental3-rotate-age"
          >
            {{ t('elemental3.certificates.age', certificateAge) }}
          </p>
          <label>{{ t('elemental3.certificates.scope') }}
            <select
              v-model="rotateScope"
              data-testid="elemental3-rotate-scope"
            >
              <option value="all">{{ t('elemental3.certificates.scopes.all') }}</option>
              <option value="controlPlane">{{ t('elemental3.certificates.scopes.controlPlane') }}</option>
              <option value="workers">{{ t('elemental3.certificates.scopes.workers') }}</option>
            </select>
          </label>
          <button
            type="button"
            class="btn bg-error ml-10"
            :disabled="!!busy || !!rotateBlock()"
            data-testid="elemental3-rotate-apply"
            @click="rotateCertificates"
          >
            {{ t('elemental3.certificates.apply') }}
          </button>
          <button
            type="button"
            class="btn role-secondary"
            @click="confirmRotate = false"
          >
            {{ t('generic.cancel') }}
          </button>
        </section>
        <Banner
          v-for="r in rotationRows"
          :key="`rotation-${ r.role }`"
          :color="r.done ? 'success' : 'info'"
          :data-testid="`elemental3-rotation-${ r.role }`"
          :data-done="`${ r.done }`"
          :label="t(r.done ? 'elemental3.certificates.done' : 'elemental3.certificates.progress', { part: t(`elemental3.pools.roles.${ r.role }`), requested: short(r.requested), replaced: r.replaced, wanted: r.wanted, old: r.old })"
        />

        <!-- Progress: what is happening, from object status only -->
        <section
          class="e3-panel"
          data-testid="elemental3-progress"
        >
          <h3>{{ t('elemental3.progress.title') }}</h3>
          <p
            v-if="waitingFor"
            class="e3-waiting"
            data-testid="elemental3-progress-waiting"
          >
            <i
              v-if="controlPlaneLost && !rancherReady"
              class="icon icon-error text-error"
            />
            <i
              v-else-if="waitingFor.state !== 'error'"
              class="icon icon-spinner icon-spin"
            />
            <i
              v-else
              class="icon icon-error text-error"
            />
            <template v-if="activeRestore">
              <b data-testid="elemental3-progress-during-restore">{{ t(activeRestore.rebuilding ? 'elemental3.progress.duringRebuild' : 'elemental3.progress.duringRestore') }}</b>
            </template>
            <template v-else-if="controlPlaneLost && !rancherReady">
              <b data-testid="elemental3-progress-lost">{{ t('elemental3.progress.controlPlaneLost') }}</b>
            </template>
            <template v-else-if="upgradeRunning && waitingFor.key === 'rancher'">
              <b>{{ t('elemental3.progress.duringUpgrade') }}</b>
            </template>
            <template v-else-if="waitingFor.key === 'rancher' && waitingFor.code === 'rancherLost'">
              <b data-testid="elemental3-progress-rancher-away">{{ t('elemental3.progress.rancherAway') }}</b>
            </template>
            <template v-else>
              <b>{{ t(`elemental3.progress.waitingFor.${ waitingFor.key }`) }}</b>
              <span v-if="waitingFor.message"> — {{ waitingFor.message }}</span>
            </template>
          </p>
          <p
            v-else
            class="e3-waiting"
            data-testid="elemental3-progress-done"
          >
            <i class="icon icon-checkmark text-success" /> <b>{{ t('elemental3.progress.provisioned') }}</b>
          </p>
          <ol class="e3-phases">
            <li
              v-for="p in phases"
              :key="p.key"
              :class="`e3-phase-${ p.state }`"
              :data-testid="`elemental3-phase-${ p.key }`"
              :data-state="p.state"
            >
              <span
                class="badge-state"
                :class="stateColor(p.state)"
              >{{ t(`elemental3.progress.state.${ p.state }`) }}</span>
              <span class="e3-phase-title">{{ t(`elemental3.progress.phase.${ p.key }`) }}</span>
              <span class="text-muted">{{ t(`elemental3.progress.detail.${ p.code }`, p.params, true) }}</span>
              <span
                v-if="p.message"
                class="e3-phase-message"
              >{{ p.message }}</span>
            </li>
          </ol>
          <p class="text-muted mb-0">
            {{ t('elemental3.progress.note') }}
          </p>
        </section>
      </template>

      <!-- Elemental release: one version for OS, Kubernetes and applications -->
      <section
        class="e3-panel"
        data-testid="elemental3-release"
      >
        <h3>{{ t('elemental3.release.title') }}</h3>
        <div class="row mb-10">
          <div class="col span-4">
            <div class="text-muted">
              {{ t('elemental3.release.current') }}
            </div>
            <div
              class="e3-version"
              data-testid="elemental3-release-current"
            >
              <template v-if="releaseUnreadable">
                {{ t(activeRestore ? 'elemental3.release.unreadableRestore' : 'elemental3.release.unreadable') }}
              </template>
              <template v-else>
                {{ currentRelease ? currentRelease.version : t('elemental3.release.unknown') }}
              </template>
            </div>
            <div class="text-muted">
              {{ t('elemental3.release.oneVersion') }}
            </div>
            <div
              v-if="releaseUnreadable"
              class="text-muted e3-small"
              data-testid="elemental3-release-unreadable"
            >
              {{ t('elemental3.release.unreadableNote') }}
              <template v-if="createdFrom">
                {{ t('elemental3.release.createdWith', { version: createdFrom.version }) }}
              </template>
            </div>
            <div
              v-else-if="currentRelease"
              class="text-muted e3-small"
            >
              {{ currentRelease.registry }}
              <template v-if="!release || !release.status || !release.status.version">
                · {{ t('elemental3.release.fromCreate') }}
              </template>
            </div>
            <div
              v-if="importedPage === 'noRelease'"
              class="text-muted e3-small"
              data-testid="elemental3-imported-no-release"
            >
              {{ t('elemental3.imported.noRelease', {}, true) }}
              <template v-if="importedCandidates.length">
                {{ t('elemental3.imported.candidates', { versions: importedCandidates.join(', ') }, true) }}
              </template>
            </div>
          </div>
          <div class="col span-5">
            <LabeledSelect
              v-model:value="targetKey"
              mode="edit"
              :options="releaseOptions"
              :taggable="true"
              :searchable="true"
              :clearable="true"
              :disabled="!rancherReady || !!releaseDenied || upgradeRunning"
              :label="t('elemental3.release.target')"
              :placeholder="t('elemental3.release.targetPlaceholder')"
              data-testid="elemental3-release-target"
            />
            <div
              class="text-muted e3-small mt-5"
              data-testid="elemental3-release-list-note"
            >
              {{ releaseListNote }}
            </div>
            <div
              v-if="pickedNote"
              class="e3-small mt-5"
              data-testid="elemental3-release-picked"
            >
              {{ pickedNote }}
            </div>
            <div
              v-if="notOffered.length"
              class="text-muted e3-small mt-5"
              data-testid="elemental3-release-not-offered"
            >
              <div
                v-for="(n, i) in notOffered"
                :key="i"
              >
                {{ n }}
              </div>
            </div>
          </div>
          <div class="col span-3">
            <button
              type="button"
              class="btn role-primary"
              :disabled="!canUpgrade"
              data-testid="elemental3-release-upgrade"
              @click="startUpgrade"
            >
              {{ t('elemental3.release.upgrade') }}
            </button>
          </div>
        </div>
        <div
          v-if="classMade && can.scaleControlPlane"
          class="mb-10"
          data-testid="elemental3-replace-upgrade"
        >
          <label class="e3-small">
            <input
              v-model="replaceMachines"
              type="checkbox"
              :disabled="!!busy"
              data-testid="elemental3-replace-upgrade-choice"
            >
            {{ t('elemental3.replaceUpgrade.choice') }}
          </label>
          <div
            v-if="replaceMachines && target && !replace.blocks.length"
            class="text-muted e3-small mt-5"
            data-testid="elemental3-replace-upgrade-plan"
          >
            {{ t(replacePlanKey, { image: replace.image.name, version: replace.version, fromImage: replace.from.image, fromVersion: replace.from.version }, true) }}
          </div>
          <div
            v-if="replaceMachines && target && replace.blocks.length"
            class="text-error e3-small mt-5"
            data-testid="elemental3-replace-upgrade-blocked"
          >
            <div
              v-for="(b, i) in replaceBlocks"
              :key="i"
            >
              {{ b }}
            </div>
          </div>
        </div>
        <div
          v-if="replacing"
          class="e3-small mb-10"
          data-testid="elemental3-replace-upgrade-progress"
        >
          {{ t(replacing.by === 'machine' ? 'elemental3.replaceUpgrade.progress' : 'elemental3.replaceUpgrade.progressByVersion', { replaced: replacing.replaced, total: replacing.total, version: cluster.spec.topology.version, image: replacing.image }, true) }}
          <span
            v-if="replacing.message"
            class="text-muted"
          >{{ replacing.message }}</span>
        </div>

        <p
          v-if="!rancherCluster && !provisioned"
          class="text-muted"
          data-testid="elemental3-release-after-import"
        >
          {{ t('elemental3.release.afterImport') }}
        </p>
        <Banner
          v-else-if="!rancherCluster"
          color="warning"
          data-testid="elemental3-release-not-visible"
          :label="t('elemental3.release.notVisible')"
        />
        <Banner
          v-else-if="interrupted"
          color="info"
          data-testid="elemental3-release-interrupted"
          :label="t('elemental3.release.interrupted', { time: short(lastWorkloadRead) })"
        />
        <Banner
          v-else-if="!rancherReady && !releaseUnreadable"
          color="info"
          :label="t('elemental3.release.notReady')"
        />
        <Banner
          v-if="releaseDenied"
          color="warning"
          data-testid="elemental3-release-denied"
          :label="t('elemental3.rights.missing', { right: releaseDenied }, true)"
        />
        <Banner
          v-if="releaseError && !interrupted && !(releaseApi === false && readiness && readiness.state === 'waiting')"
          color="error"
          data-testid="elemental3-release-error"
          :label="releaseError"
        />
        <Banner
          v-if="targetInvalid"
          color="error"
          :label="t('elemental3.release.targetInvalid')"
        />
        <Banner
          v-if="currentWithdrawnText"
          color="warning"
          data-testid="elemental3-release-current-withdrawn"
          :label="currentWithdrawnText"
        />
        <Banner
          v-if="pickedWithdrawnText && !upgradeRunning"
          color="error"
          data-testid="elemental3-release-picked-withdrawn"
          :label="pickedWithdrawnText"
        />
        <Banner
          v-if="picked && picked.stale && !upgradeRunning"
          color="warning"
          data-testid="elemental3-release-picked-stale"
          :label="t('elemental3.release.pickedStale', { version: picked.version, source: picked.catalogSource || picked.registry, registry: picked.registry })"
        />

        <div
          v-if="canRecordInstalled"
          class="mb-10"
          data-testid="elemental3-record-installed"
        >
          {{ t('elemental3.release.recordInstalled.text', { version: createdFrom.version }) }}
          <button
            type="button"
            class="btn btn-sm role-secondary ml-5"
            :disabled="!!busy"
            data-testid="elemental3-record-installed-button"
            @click="recordInstalled"
          >
            {{ t('elemental3.release.recordInstalled.button', { version: createdFrom.version }) }}
          </button>
          <div class="text-muted e3-small">
            {{ t('elemental3.release.recordInstalled.note') }}
          </div>
        </div>
        <Banner
          v-if="classImageNote"
          color="info"
          data-testid="elemental3-template-image-note"
          :label="classImageNote"
        />
        <div
          v-if="sections.nodeImage && (nodeImage.state !== 'none' || nodeImageDone)"
          class="mb-10"
          data-testid="elemental3-node-image"
          :data-state="nodeImage.state"
        >
          <Banner
            v-if="nodeImage.state === 'ready'"
            color="warning"
            :label="t('elemental3.nodeImage.ready', { release: nodeImage.release, image: nodeImage.image.name, templates: nodeImage.edits.filter((e) => e.state === 'stale').map((e) => `${ e.templateName } (${ e.from })`).join(', ') })"
          />
          <button
            v-if="nodeImage.state === 'ready'"
            type="button"
            class="btn btn-sm role-primary"
            :disabled="!!busy"
            data-testid="elemental3-node-image-use"
            @click="useNodeImage"
          >
            {{ t('elemental3.nodeImage.use', { release: nodeImage.release }) }}
          </button>
          <Banner
            v-if="nodeImage.state === 'noImage'"
            color="info"
            data-testid="elemental3-node-image-none"
            :label="t('elemental3.nodeImage.noImage', { release: nodeImage.release })"
          />
          <div
            v-if="nodeImageDone && nodeImage.state !== 'ready'"
            class="text-success e3-small"
            data-testid="elemental3-node-image-done"
          >
            {{ t('elemental3.nodeImage.done', { what: nodeImageDone }) }}
          </div>
          <div
            v-if="nodeImage.edits.some((e) => e.state === 'off')"
            class="text-muted e3-small"
            data-testid="elemental3-node-image-control-plane"
          >
            {{ t('elemental3.nodeImage.controlPlane', { templates: nodeImage.edits.filter((e) => e.state === 'off').map((e) => `${ e.templateName } (${ e.from })`).join(', ') }) }}
          </div>
        </div>
        <div
          v-if="rancherReady && !releaseDenied && !upgradeRunning"
          class="mb-10"
          data-testid="elemental3-rollout"
        >
          <a
            href="#"
            data-testid="elemental3-rollout-toggle"
            @click.prevent="showRollout = !showRollout"
          >{{ t(showRollout ? 'elemental3.rollout.hide' : 'elemental3.rollout.show') }}</a>
          <span class="text-muted e3-small ml-10">{{ t('elemental3.rollout.summary', { workers: rollout.workerConcurrency, controlPlanes: rollout.controlPlaneConcurrency, drain: rollout.drain ? (rollout.drainEveryNode ? 'every' : 'on') : 'off', minutes: rollout.drainTimeoutMinutes }, true) }}</span>
          <div
            v-for="l in rolloutLowered"
            :key="l.field"
            class="text-muted e3-small"
            :data-testid="`elemental3-rollout-lowered-${ l.field }`"
          >
            {{ t(`elemental3.rollout.lowered.${ l.field }`, { from: l.from, to: l.to }, true) }}
          </div>
          <div
            v-if="showRollout"
            class="e3-rollout mt-5"
          >
            <label>{{ t('elemental3.rollout.workerConcurrency') }}
              <input
                v-model.number="rollout.workerConcurrency"
                type="number"
                min="1"
                class="e3-number"
                data-testid="elemental3-rollout-worker-concurrency"
              >
            </label>
            <label>{{ t('elemental3.rollout.controlPlaneConcurrency') }}
              <input
                v-model.number="rollout.controlPlaneConcurrency"
                type="number"
                min="1"
                class="e3-number"
                data-testid="elemental3-rollout-control-plane-concurrency"
              >
            </label>
            <label>
              <input
                v-model="rollout.drain"
                type="checkbox"
                data-testid="elemental3-rollout-drain"
              >
              {{ t('elemental3.rollout.drain') }}
            </label>
            <label class="ml-20">
              <input
                v-model="rollout.drainEveryNode"
                type="checkbox"
                :disabled="!rollout.drain"
                data-testid="elemental3-rollout-drain-every-node"
              >
              {{ t('elemental3.rollout.drainEveryNode') }}
            </label>
            <label>{{ t('elemental3.rollout.drainTimeout') }}
              <input
                v-model.number="rollout.drainTimeoutMinutes"
                type="number"
                min="1"
                max="360"
                class="e3-number"
                :disabled="!rollout.drain"
                data-testid="elemental3-rollout-drain-timeout"
              >
            </label>
            <label
              v-if="lcmNodeTimeout"
              data-testid="elemental3-rollout-node-timeout-label"
            >{{ t('elemental3.rollout.kubernetesNodeTimeoutMinutes') }}
              <input
                v-model.number="rollout.kubernetesNodeTimeoutMinutes"
                type="number"
                min="0"
                max="1440"
                class="e3-number"
                data-testid="elemental3-rollout-node-timeout"
              >
            </label>
            <p
              v-if="lcmNodeTimeout"
              class="text-muted e3-small mb-0"
              data-testid="elemental3-rollout-node-timeout-note"
            >
              {{ t('elemental3.rollout.nodeTimeoutNote', { lcm: nodeTimeoutLcm }, true) }}
            </p>
            <p class="text-muted e3-small mb-0">
              {{ t('elemental3.rollout.note', {}, true) }}
            </p>
          </div>
          <Banner
            v-for="p in rolloutIssues"
            :key="p.field"
            color="error"
            :data-testid="`elemental3-rollout-problem-${ p.field }`"
            :label="t(`elemental3.rollout.problem.${ p.code }`, { field: t(`elemental3.rollout.${ p.field }`), ...p.params }, true)"
          />
        </div>

        <div
          v-if="readiness"
          class="e3-readiness mb-10"
          :class="`e3-readiness-${ readiness.state }`"
          data-testid="elemental3-upgrade-readiness"
          :data-state="readiness.state"
        >
          <div class="e3-readiness-title">
            <i
              v-if="readiness.state === 'waiting'"
              class="icon icon-spinner icon-spin"
            />
            <i
              v-else
              class="icon"
              :class="readiness.state === 'ready' ? 'icon-checkmark text-success' : 'icon-warning text-warning'"
            />
            <b>{{ t(`elemental3.readiness.title.${ readinessText }`) }}</b>
          </div>
          <p
            v-if="readiness.state !== 'ready'"
            class="mb-5"
          >
            {{ t(`elemental3.readiness.explain.${ readinessText }`) }}
          </p>
          <ul class="e3-checks">
            <li
              v-for="c in readiness.checks"
              :key="c.key"
              :data-testid="`elemental3-readiness-${ c.key }`"
              :data-passed="`${ c.passed }`"
            >
              <i
                class="icon"
                :class="checkIcon(c.passed)"
              />
              {{ t(`elemental3.readiness.${ c.key }.${ c.code }`, c.params, true) }}
            </li>
          </ul>
        </div>

        <div
          v-if="target"
          class="mb-10"
          data-testid="elemental3-preflight"
        >
          <h4>{{ t('elemental3.preflight.title', { version: target.version }) }}</h4>
          <ul class="e3-checks">
            <li
              v-for="c in preflightChecks"
              :key="c.key"
              :data-testid="`elemental3-preflight-${ c.key }`"
              :data-passed="`${ c.passed }`"
            >
              <i
                class="icon"
                :class="checkIcon(c.passed)"
              />
              {{ t(`elemental3.preflight.${ c.key }.${ c.passed === true ? 'ok' : (c.passed === false ? 'failed' : 'unknown') }`, c.params, true) }}
            </li>
          </ul>
          <p class="text-muted e3-small mb-0">
            {{ t('elemental3.preflight.note', { manifest: `${ target.registry }:${ target.version }` }) }}
          </p>
        </div>

        <div
          v-if="release"
          data-testid="elemental3-upgrade-progress"
        >
          <h4>
            {{ t(componentChange.state === 'none' ? 'elemental3.release.progressTitle' : 'elemental3.components.progressTitle', { version: release.spec.version }) }}
            <span
              class="badge-state"
              :class="stateColor(upgrade)"
              data-testid="elemental3-upgrade-state"
              :data-state="upgrade"
            >{{ t(`elemental3.release.state.${ upgrade }`) }}</span>
          </h4>
          <div
            v-if="lcmProgress.present"
            class="e3-upgrade-percent mb-10"
            data-testid="elemental3-upgrade-percent"
            :data-percent="lcmProgress.percent"
            :data-nodes-upgraded="lcmProgress.nodesUpgraded"
            :data-nodes-total="lcmProgress.nodesTotal"
            :data-phase="lcmProgress.phase"
          >
            <div
              class="e3-bar"
              role="progressbar"
              aria-valuemin="0"
              aria-valuemax="100"
              :aria-valuenow="lcmProgress.percent"
            >
              <div
                class="e3-bar-fill"
                :style="{ width: `${ lcmProgress.percent }%` }"
              />
            </div>
            <span>
              <b>{{ t('elemental3.release.percent', { percent: lcmProgress.percent }) }}</b>
              · {{ t(componentChange.state === 'none' ? 'elemental3.release.nodesUpgraded' : 'elemental3.release.nodesNotVisited', { done: lcmProgress.nodesUpgraded, total: lcmProgress.nodesTotal }) }}
              <template v-if="lcmProgress.currentNodes.length">
                · {{ t('elemental3.release.currentNodes', { nodes: lcmProgress.currentNodes.join(', ') }) }}
              </template>
            </span>
          </div>
          <div
            v-if="lcmTrialFallbacks.length"
            class="mb-10"
            data-testid="elemental3-trial-fallbacks"
            :data-count="lcmTrialFallbacks.length"
          >
            <Banner color="error">
              <div>
                <b>{{ t('elemental3.trialFallback.title', { count: lcmTrialFallbacks.length }, true) }}</b>
                <ul class="e3-checks">
                  <li
                    v-for="f in lcmTrialFallbacks"
                    :key="`${ f.plan }/${ f.node }`"
                    :data-testid="`elemental3-trial-fallback-${ f.node }`"
                    :data-phase="f.phase"
                  >
                    {{ t('elemental3.trialFallback.node', { node: f.node, phase: f.phase || '?', time: short(f.at) }, true) }}
                    <span
                      v-if="f.message"
                      class="text-muted e3-small"
                    >{{ f.message }}</span>
                  </li>
                </ul>
                <span class="e3-small">{{ t('elemental3.trialFallback.next', {}, true) }}</span>
                <div
                  v-if="!upgradeRunning"
                  class="mt-5"
                  data-testid="elemental3-trial-fallback-retry-box"
                >
                  <p class="e3-small mb-5">
                    <i class="icon icon-warning" /> {{ t('elemental3.trialFallback.retryWarning', {}, true) }}
                  </p>
                  <button
                    type="button"
                    class="btn btn-sm role-secondary"
                    :disabled="!!busy"
                    data-testid="elemental3-trial-fallback-retry"
                    @click="retryUpgrade"
                  >
                    {{ t('elemental3.trialFallback.retry', { count: lcmTrialFallbacks.length }, true) }}
                  </button>
                  <span
                    v-if="failure.retryRequested"
                    class="text-muted e3-small ml-10"
                  >{{ t('elemental3.failure.retryRequested', { time: short(failure.retryRequested) }) }}</span>
                </div>
              </div>
            </Banner>
          </div>
          <div
            v-if="lcmFailedAttempts.length"
            class="mb-10"
            data-testid="elemental3-failed-attempts"
            :data-count="lcmFailedAttempts.length"
          >
            <b>{{ t('elemental3.failedAttempts.title', { count: lcmFailedAttempts.length }, true) }}</b>
            <span class="text-muted e3-small">{{ t(attemptsNote) }}</span>
            <ul class="e3-checks">
              <li
                v-for="a in lcmFailedAttempts"
                :key="`${ a.pod }/${ a.container }`"
                :data-testid="`elemental3-failed-attempt-${ a.node }`"
              >
                <i class="icon icon-warning text-warning" />
                {{ t(a.container ? 'elemental3.failedAttempts.container' : 'elemental3.failedAttempts.pod', { node: a.node, time: short(a.at), plan: a.plan, container: a.container, exitCode: a.exitCode === null ? '?' : a.exitCode, reason: a.reason || '-' }, true) }}
                <span
                  v-if="a.message"
                  class="text-muted e3-small"
                >{{ a.message }}</span>
              </li>
            </ul>
          </div>
          <div
            v-if="lcmCatchUp.present"
            class="mb-10"
            data-testid="elemental3-catch-up"
            :data-failed="`${ lcmCatchUp.failed }`"
          >
            <Banner
              :color="lcmCatchUp.failed ? 'error' : 'info'"
              :label="t(lcmCatchUp.failed ? 'elemental3.catchUp.failed' : 'elemental3.catchUp.running', { version: release.spec.version, nodes: lcmCatchUp.nodes.join(', '), count: lcmCatchUp.nodes.length }, true)"
            />
            <div class="e3-small">
              {{ lcmCatchUp.message }}
            </div>
          </div>
          <div
            v-if="failure.failed || failure.retrying"
            class="mb-10"
            data-testid="elemental3-upgrade-failure"
            :data-gave-up="`${ failure.gaveUp }`"
            :data-retrying="`${ failure.retrying }`"
            :data-node-timeout="`${ !!failure.nodeTimeout }`"
          >
            <Banner
              v-if="failure.nodeTimeout"
              color="error"
              data-testid="elemental3-upgrade-node-timeout"
              :label="t('elemental3.failure.nodeTimeout', { limit: failure.nodeTimeout.limit || '?', nodes: failure.nodeTimeout.nodes.join(', ') || '?', count: failure.nodeTimeout.nodes.length }, true)"
            />
            <Banner
              v-else
              :color="failure.gaveUp ? 'error' : 'warning'"
              :label="t(failure.gaveUp ? 'elemental3.failure.gaveUp' : (failure.retrying ? 'elemental3.failure.retrying' : 'elemental3.failure.failed'), { phases: failure.phases.map((p) => t(`elemental3.release.phase.${ p }`, {}, true)).join(', '), nodes: failure.nodes.join(', '), hasNodes: failure.nodes.length ? 'yes' : 'no' }, true)"
            />
            <div
              class="e3-small"
              data-testid="elemental3-upgrade-failure-reason"
            >
              {{ failure.message }}
            </div>
            <p
              v-if="chartFix && chartFix.upgrade"
              class="text-muted e3-small mt-5 mb-5"
              data-testid="elemental3-upgrade-failure-chart"
            >
              {{ t('elemental3.failure.noteChart', {}, true) }}
            </p>
            <p
              v-if="lcmTrialFallbacks.length"
              class="text-muted e3-small mt-5 mb-5"
            >
              {{ t('elemental3.failure.noteFallback', {}, true) }}
            </p>
            <p
              v-else-if="!failure.nodeTimeout && (!chartFix || !chartFix.upgrade)"
              class="text-muted e3-small mt-5 mb-5"
            >
              {{ t('elemental3.failure.note', {}, true) }}
            </p>
            <div
              v-if="failure.nodeTimeout"
              class="mt-5"
              data-testid="elemental3-upgrade-node-timeout-retry-box"
            >
              <p class="e3-small mb-5">
                {{ t('elemental3.failure.nodeTimeoutNote', { limit: failure.nodeTimeout.limit || '?', count: failure.nodeTimeout.nodes.length }, true) }}
              </p>
              <button
                type="button"
                class="btn btn-sm role-primary"
                :disabled="!!busy"
                data-testid="elemental3-upgrade-node-timeout-retry"
                @click="retryUpgrade"
              >
                {{ t('elemental3.failure.nodeTimeoutRetry') }}
              </button>
            </div>
            <button
              v-if="failure.gaveUp"
              type="button"
              class="btn btn-sm role-primary"
              :disabled="!!busy"
              data-testid="elemental3-upgrade-retry"
              @click="retryUpgrade"
            >
              {{ t('elemental3.failure.retry') }}
            </button>
            <span
              v-if="failure.retryRequested"
              class="text-muted e3-small ml-10"
              data-testid="elemental3-upgrade-retry-requested"
            >{{ t('elemental3.failure.retryRequested', { time: short(failure.retryRequested) }) }}</span>
          </div>
          <div
            v-if="lcmPreflight.present"
            class="mb-10"
            data-testid="elemental3-cluster-preflight"
            :data-passed="`${ lcmPreflight.passed }`"
          >
            <b>{{ t('elemental3.clusterPreflight.title', { version: lcmPreflight.version }) }}</b>
            <span
              v-if="lcmPreflight.checkedAt"
              class="text-muted e3-small"
            >{{ t('elemental3.clusterPreflight.checkedAt', { time: short(lcmPreflight.checkedAt) }) }}</span>
            <Banner
              v-if="lcmPreflight.blocked"
              color="error"
              data-testid="elemental3-cluster-preflight-blocked"
              :label="t('elemental3.clusterPreflight.blocked', { version: lcmPreflight.version })"
            />
            <Banner
              v-if="lcmPreflight.pending"
              color="info"
              data-testid="elemental3-cluster-preflight-pending"
              :label="t('elemental3.clusterPreflight.pending', { version: lcmPreflight.version })"
            />
            <div
              v-if="giveUpPlan.how"
              class="mb-10"
              data-testid="elemental3-give-up"
              :data-how="giveUpPlan.how"
            >
              <button
                v-if="!giveUpAsk"
                type="button"
                class="btn btn-sm role-secondary"
                :disabled="!!busy"
                data-testid="elemental3-give-up-ask"
                @click="giveUpAsk = true"
              >
                {{ t('elemental3.giveUp.ask', { version: giveUpPlan.target }) }}
              </button>
              <template v-else>
                <span class="mr-10">{{ t(`elemental3.giveUp.confirm.${ giveUpPlan.how }`, { version: giveUpPlan.target, applied: giveUpPlan.applied }, true) }}</span>
                <button
                  type="button"
                  class="btn btn-sm role-primary mr-5"
                  :disabled="!!busy"
                  data-testid="elemental3-give-up-confirm"
                  @click="giveUpUpgrade"
                >
                  {{ t('elemental3.giveUp.yes') }}
                </button>
                <button
                  type="button"
                  class="btn btn-sm role-secondary"
                  :disabled="!!busy"
                  data-testid="elemental3-give-up-cancel"
                  @click="giveUpAsk = false"
                >
                  {{ t('elemental3.giveUp.no') }}
                </button>
              </template>
            </div>
            <ul class="e3-checks">
              <li
                v-for="c in lcmPreflight.checks"
                :key="c.name"
                :data-testid="`elemental3-cluster-preflight-${ c.name }`"
                :data-state="c.state"
              >
                <i
                  class="icon"
                  :class="checkIcon(c.state === 'Passed' ? true : (c.state === 'Failed' ? false : null))"
                />
                <b>{{ checkLabel(c.name) }}</b>
                {{ c.message }}
              </li>
            </ul>
          </div>
          <ol class="e3-phases">
            <li
              v-for="p in upgradePhaseList"
              :key="p.type"
              :data-testid="`elemental3-upgrade-phase-${ p.type }`"
              :data-state="p.state"
            >
              <span
                class="badge-state"
                :class="stateColor(p.state)"
              >{{ t(`elemental3.progress.state.${ p.state }`) }}</span>
              <span class="e3-phase-title">{{ t(`elemental3.release.phase.${ p.type }`) }}</span>
              <span class="text-muted">{{ p.message }}</span>
              <span
                v-if="p.since"
                class="text-muted e3-small"
              >{{ short(p.since) }}</span>
            </li>
          </ol>
        </div>

        <table
          v-if="nodeList && nodeList.length"
          class="e3-table"
          data-testid="elemental3-nodes"
        >
          <thead>
            <tr>
              <th>{{ t('elemental3.nodes.name') }}</th>
              <th>{{ t('elemental3.nodes.roles') }}</th>
              <th>{{ t('elemental3.nodes.state') }}</th>
              <th>{{ t('elemental3.nodes.kubelet') }}</th>
              <th>{{ t('elemental3.nodes.os') }}</th>
              <th>{{ t('elemental3.nodes.kernel') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="n in nodeList"
              :key="n.name"
            >
              <td>{{ n.name }}</td>
              <td>{{ n.roles }}</td>
              <td>
                {{ n.ready ? t('elemental3.nodes.ready') : t('elemental3.nodes.notReady') }}<template v-if="n.cordoned">
                  , {{ t('elemental3.nodes.cordoned') }}
                </template>
              </td>
              <td>{{ n.kubelet }}</td>
              <td>{{ n.osImage }}</td>
              <td>{{ n.kernel }}</td>
            </tr>
          </tbody>
        </table>
        <p class="text-muted e3-small mb-0">
          {{ t('elemental3.release.rollbackNote') }}
        </p>
      </section>

      <Tabbed
        :side-tabs="false"
        :default-tab="sections.pools ? 'pools' : 'components'"
        :use-hash="false"
      >
        <Tab
          v-if="sections.pools"
          name="pools"
          :label="t('elemental3.pools.title')"
          :weight="4"
        >
          <table
            class="e3-table"
            data-testid="elemental3-pools"
          >
            <thead>
              <tr>
                <th>{{ t('elemental3.pools.pool') }}</th>
                <th>{{ t('elemental3.pools.role') }}</th>
                <th>{{ t('elemental3.pools.machines') }}</th>
                <th>{{ t('elemental3.pools.size') }}</th>
                <th>{{ t('elemental3.fields.kubernetesVersion') }}</th>
                <th>{{ t('elemental3.pools.scale') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="p in pools"
                :key="p.key"
                :data-testid="`elemental3-pool-${ p.role }`"
              >
                <td>{{ p.name }}</td>
                <td>{{ t(`elemental3.pools.roles.${ p.role }`) }}</td>
                <td :data-testid="`elemental3-pool-${ p.role }-count`">
                  {{ t('elemental3.pools.readyOf', { ready: p.ready, desired: p.desired }) }}
                </td>
                <td :data-testid="`elemental3-pool-${ p.role }-size`">
                  <template v-if="p.cpu">
                    {{ p.cpu }} CPU · {{ p.memory }} · {{ p.disk }}
                  </template>
                  <template v-if="p.role === 'worker' && p.size">
                    <button
                      v-if="resizing !== p.key"
                      type="button"
                      class="btn btn-sm role-secondary ml-10"
                      :disabled="!can.resizeWorkers || !!busy || upgradeRunning"
                      :title="can.resizeWorkers ? (upgradeRunning ? t('elemental3.pools.notDuringUpgrade') : '') : t('elemental3.pools.cannotResize')"
                      data-testid="elemental3-pool-worker-resize"
                      @click="openResize(p)"
                    >
                      {{ t('elemental3.pools.resize') }}
                    </button>
                    <div
                      v-else
                      class="e3-resize"
                      data-testid="elemental3-pool-worker-resize-form"
                    >
                      <label>{{ t('elemental3.fields.cpu') }}
                        <input
                          v-model="resizeTo.cpu"
                          type="number"
                          min="1"
                          data-testid="elemental3-pool-worker-resize-cpu"
                        >
                      </label>
                      <label>{{ t('elemental3.pools.memoryGi') }}
                        <input
                          v-model="resizeTo.memory"
                          type="number"
                          min="1"
                          data-testid="elemental3-pool-worker-resize-memory"
                        >
                      </label>
                      <button
                        type="button"
                        class="btn btn-sm bg-error"
                        :disabled="!resizeChanged(p) || !!busy"
                        data-testid="elemental3-pool-worker-resize-apply"
                        @click="resizePool(p)"
                      >
                        {{ t('elemental3.pools.resizeApply') }}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm role-secondary"
                        @click="resizing = ''"
                      >
                        {{ t('generic.cancel') }}
                      </button>
                      <div class="text-muted e3-small">
                        {{ t('elemental3.pools.resizeNote') }}
                      </div>
                    </div>
                  </template>
                </td>
                <td :data-testid="`elemental3-pool-${ p.role }-version`">
                  <template v-if="p.running">
                    {{ p.running }}
                    <div
                      v-if="p.drift"
                      class="text-muted e3-small"
                      :data-testid="`elemental3-pool-${ p.role }-declared`"
                    >
                      {{ t('elemental3.versions.declaredShort', { version: p.version }) }}
                    </div>
                  </template>
                  <template v-else>
                    {{ t('elemental3.versions.declaredOnly', { version: p.version }) }}
                  </template>
                </td>
                <td class="e3-nowrap">
                  <button
                    type="button"
                    class="btn btn-sm role-secondary"
                    :disabled="!p.canScale || p.desired <= p.min || !!busy"
                    :title="p.canScale ? '' : t('elemental3.pools.cannotScale')"
                    :data-testid="`elemental3-pool-${ p.role }-minus`"
                    @click="confirmScaleDown = p.key"
                  >
                    −
                  </button>
                  <span
                    class="e3-desired"
                    :data-testid="`elemental3-pool-${ p.role }-desired`"
                  >{{ p.desired }}</span>
                  <button
                    type="button"
                    class="btn btn-sm role-secondary"
                    :disabled="!p.canScale || !!busy"
                    :title="p.canScale ? '' : t('elemental3.pools.cannotScale')"
                    :data-testid="`elemental3-pool-${ p.role }-plus`"
                    @click="scale(p, 1)"
                  >
                    +
                  </button>
                  <span
                    v-if="confirmScaleDown === p.key"
                    class="ml-10"
                  >
                    {{ t('elemental3.pools.scaleDownConfirm', { name: p.name }) }}
                    <button
                      type="button"
                      class="btn btn-sm bg-error"
                      :data-testid="`elemental3-pool-${ p.role }-minus-confirm`"
                      @click="scale(p, -1)"
                    >
                      {{ t('elemental3.pools.remove') }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm role-secondary"
                      @click="confirmScaleDown = ''"
                    >
                      {{ t('generic.cancel') }}
                    </button>
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
          <p
            v-if="pools.some((p) => p.drift)"
            class="text-muted e3-small"
            data-testid="elemental3-pools-declared-note"
          >
            {{ t('elemental3.versions.declaredDiffers') }}
          </p>
          <div
            v-for="p in workerPools"
            :key="`settings-${ p.key }`"
            class="e3-pool-settings"
            :data-testid="`elemental3-pool-settings-${ p.name }`"
          >
            <div
              class="e3-setting"
              data-testid="elemental3-auto-replace"
              :data-state="p.healthCheck ? 'on' : 'off'"
            >
              <b class="mr-5">{{ t('elemental3.autoReplace.title') }}</b>
              <template v-if="healthChecks === null">
                {{ t('elemental3.autoReplace.unreadable') }}
              </template>
              <template v-else-if="p.healthCheck">
                <span data-testid="elemental3-auto-replace-state">{{ [t('elemental3.autoReplace.on', { minutes: p.healthCheck.minutes }), p.healthCheck.expected !== undefined ? t('elemental3.autoReplace.status', { healthy: p.healthCheck.healthy || 0, expected: p.healthCheck.expected }) : '', p.healthCheck.remediating ? '' : t('elemental3.autoReplace.paused')].filter((x) => !!x).join(' ') }}</span>
                <button
                  type="button"
                  class="btn btn-sm role-secondary ml-10"
                  :disabled="!can.healthCheck || !!busy"
                  :title="can.healthCheck ? '' : t('elemental3.autoReplace.cannot')"
                  data-testid="elemental3-auto-replace-off"
                  @click="disableAutoReplace(p)"
                >
                  {{ t('elemental3.autoReplace.turnOff') }}
                </button>
              </template>
              <template v-else>
                <span data-testid="elemental3-auto-replace-state">{{ t('elemental3.autoReplace.off') }}</span>
                <label class="ml-10">{{ t('elemental3.autoReplace.minutes') }}
                  <input
                    v-model="replaceMinutes[p.key]"
                    type="number"
                    min="1"
                    :placeholder="`${ defaultMinutes }`"
                    data-testid="elemental3-auto-replace-minutes"
                  >
                </label>
                <button
                  type="button"
                  class="btn btn-sm role-secondary"
                  :disabled="!can.healthCheck || !!busy || !minutesValid(p)"
                  :title="can.healthCheck ? '' : t('elemental3.autoReplace.cannot')"
                  data-testid="elemental3-auto-replace-on"
                  @click="enableAutoReplace(p)"
                >
                  {{ t('elemental3.autoReplace.turnOn') }}
                </button>
              </template>
            </div>
            <div
              class="e3-setting"
              data-testid="elemental3-labels"
            >
              <b class="mr-5">{{ t('elemental3.labels.title') }}</b>
              <template v-if="relabeling !== p.key">
                <span data-testid="elemental3-labels-current">{{ p.labels === undefined ? t('elemental3.labels.unreadable') : (p.labels.length ? p.labels.join(', ') : t('elemental3.labels.none')) }}</span>
                <button
                  type="button"
                  class="btn btn-sm role-secondary ml-10"
                  :disabled="!can.relabelWorkers || p.labels === undefined || !!busy || upgradeRunning"
                  :title="can.relabelWorkers ? (upgradeRunning ? t('elemental3.pools.notDuringUpgrade') : '') : t('elemental3.labels.cannot')"
                  data-testid="elemental3-labels-edit"
                  @click="openRelabel(p)"
                >
                  {{ t('elemental3.labels.edit') }}
                </button>
              </template>
              <template v-else>
                <input
                  v-model="labelsText"
                  type="text"
                  class="e3-labels-input"
                  :placeholder="t('elemental3.labels.placeholder')"
                  data-testid="elemental3-labels-input"
                >
                <button
                  type="button"
                  class="btn btn-sm bg-error"
                  :disabled="!labelsChanged(p) || !!busy"
                  data-testid="elemental3-labels-apply"
                  @click="relabelPool(p)"
                >
                  {{ t('elemental3.labels.apply') }}
                </button>
                <button
                  type="button"
                  class="btn btn-sm role-secondary"
                  @click="relabeling = ''"
                >
                  {{ t('generic.cancel') }}
                </button>
                <div
                  v-for="(e, i) in labelErrors()"
                  :key="i"
                  class="text-error e3-small"
                  data-testid="elemental3-labels-error"
                >
                  {{ e }}
                </div>
                <div class="text-muted e3-small">
                  {{ t('elemental3.labels.note') }}
                </div>
              </template>
            </div>
          </div>
          <Banner
            v-if="denied.scaleWorkers || denied.scaleControlPlane"
            color="warning"
            data-testid="elemental3-pools-denied"
            :label="t('elemental3.rights.missing', { right: [denied.scaleWorkers, denied.scaleControlPlane].filter((x) => !!x).join('; ') })"
          />

          <h4 class="mt-20">
            {{ t('elemental3.machines.title') }}
          </h4>
          <Banner
            v-if="denied.machines"
            color="warning"
            data-testid="elemental3-machines-denied"
            :label="t('elemental3.rights.missing', { right: denied.machines })"
          />
          <table
            v-else
            class="e3-table"
            data-testid="elemental3-machines"
          >
            <thead>
              <tr>
                <th>{{ t('elemental3.machines.name') }}</th>
                <th>{{ t('elemental3.pools.role') }}</th>
                <th>{{ t('elemental3.machines.phase') }}</th>
                <th>{{ t('elemental3.machines.node') }}</th>
                <th>{{ t('elemental3.machines.message') }}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="m in machineList"
                :key="m.name"
              >
                <td>{{ m.name }}</td>
                <td>{{ t(`elemental3.pools.roles.${ m.role }`) }}</td>
                <td>{{ m.phase }}</td>
                <td>{{ m.node }}</td>
                <td>{{ m.message }}</td>
                <td class="e3-machine-actions">
                  <template v-if="m.role === 'controlPlane'">
                    <span
                      v-if="confirmReplace === m.name"
                      :data-testid="`elemental3-machine-replace-ask-${ m.name }`"
                    >
                      {{ t('elemental3.machines.cpReplace.confirm', { others: cpReplace(m.name).params.others }) }}
                      <button
                        type="button"
                        class="btn btn-sm bg-error"
                        :disabled="!cpReplace(m.name).allowed"
                        :data-testid="`elemental3-machine-replace-confirm-${ m.name }`"
                        @click="replaceMachine(m.name)"
                      >
                        {{ t('elemental3.machines.replace') }}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm role-secondary"
                        @click="confirmReplace = ''"
                      >
                        {{ t('generic.cancel') }}
                      </button>
                    </span>
                    <button
                      v-else
                      type="button"
                      class="btn btn-sm role-secondary"
                      :disabled="!can.replaceMachine || !!busy || upgradeRunning || !!activeRestore || !cpReplace(m.name).allowed"
                      :title="!can.replaceMachine ? t('elemental3.machines.cannotReplace') : (cpReplace(m.name).allowed ? (upgradeRunning ? t('elemental3.machines.cpReplace.blocked.upgradeRunning') : '') : t(`elemental3.machines.cpReplace.blocked.${ cpReplace(m.name).reason }`, cpReplace(m.name).params, true))"
                      :data-testid="`elemental3-machine-replace-${ m.name }`"
                      data-replace="controlPlane"
                      :data-blocked="cpReplace(m.name).reason"
                      @click="confirmReplace = m.name"
                    >
                      {{ t('elemental3.machines.replace') }}
                    </button>
                  </template>
                  <template v-if="m.role === 'worker'">
                    <span
                      v-if="confirmReplace === m.name"
                      :data-testid="`elemental3-machine-replace-ask-${ m.name }`"
                    >
                      {{ t('elemental3.machines.replaceConfirm') }}
                      <button
                        type="button"
                        class="btn btn-sm bg-error"
                        :data-testid="`elemental3-machine-replace-confirm-${ m.name }`"
                        @click="replaceMachine(m.name)"
                      >
                        {{ t('elemental3.machines.replace') }}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm role-secondary"
                        @click="confirmReplace = ''"
                      >
                        {{ t('generic.cancel') }}
                      </button>
                    </span>
                    <button
                      v-else
                      type="button"
                      class="btn btn-sm role-secondary"
                      :disabled="!can.replaceMachine || !!busy || m.phase === 'Deleting'"
                      :title="can.replaceMachine ? '' : t('elemental3.machines.cannotReplace')"
                      :data-testid="`elemental3-machine-replace-${ m.name }`"
                      data-replace="worker"
                      @click="confirmReplace = m.name"
                    >
                      {{ t('elemental3.machines.replace') }}
                    </button>
                  </template>
                </td>
              </tr>
              <tr v-if="!machineList.length">
                <td colspan="6">
                  {{ t('elemental3.machines.none') }}
                </td>
              </tr>
            </tbody>
          </table>
        </Tab>

        <Tab
          v-if="sections.snapshots"
          name="snapshots"
          :label="t('elemental3.snapshots.title')"
          :weight="3.5"
        >
          <div
            class="e3-setting"
            data-testid="elemental3-snapshot-schedule"
          >
            <b class="mr-5">{{ t('elemental3.snapshots.schedule') }}</b>
            <template v-if="!editingSchedule">
              <span data-testid="elemental3-snapshot-schedule-current">{{ schedule.enabled ? t(schedule.stated ? 'elemental3.snapshots.scheduleStated' : 'elemental3.snapshots.scheduleDefault', { cron: schedule.cron, retention: schedule.retention }) : t('elemental3.snapshots.scheduleOff') }}<template v-if="schedule.s3">
                · S3 {{ schedule.s3 }} ({{ t(schedule.s3Config.skipTlsVerify ? 'elemental3.snapshots.s3.notVerified' : (schedule.s3CaSecret ? 'elemental3.snapshots.s3.verifiedCa' : 'elemental3.snapshots.s3.verified')) }})
              </template></span>
              <button
                type="button"
                class="btn btn-sm role-secondary ml-10"
                :disabled="!can.scaleControlPlane || !!busy || upgradeRunning || !!activeRestore || !controlPlane"
                :title="can.scaleControlPlane ? (upgradeRunning ? t('elemental3.pools.notDuringUpgrade') : (activeRestore ? t('elemental3.restore.block.restoreRunning') : '')) : t('elemental3.snapshots.cannotSchedule')"
                data-testid="elemental3-snapshot-schedule-edit"
                @click="openSchedule"
              >
                {{ t('elemental3.snapshots.scheduleEdit') }}
              </button>
            </template>
            <template v-else>
              <label>{{ t('elemental3.snapshots.cron') }}
                <input
                  v-model="scheduleTo.cron"
                  type="text"
                  data-testid="elemental3-snapshot-cron"
                >
              </label>
              <label>{{ t('elemental3.snapshots.retention') }}
                <input
                  v-model="scheduleTo.retention"
                  type="number"
                  min="1"
                  data-testid="elemental3-snapshot-retention"
                >
              </label>
              <label class="e3-check">
                <input
                  v-model="scheduleTo.s3"
                  type="checkbox"
                  data-testid="elemental3-snapshot-s3"
                >
                {{ t('elemental3.snapshots.s3.enable') }}
              </label>
              <div
                v-if="scheduleTo.s3"
                class="e3-s3"
                data-testid="elemental3-snapshot-s3-form"
              >
                <label
                  v-for="f in ['endpoint', 'bucket', 'folder', 'region', 'accessKey', 'secretKey']"
                  :key="f"
                  :class="{ 'text-error': s3Invalid.includes(f) }"
                >{{ t(`elemental3.snapshots.s3.${ f }`) }}
                  <input
                    v-model="scheduleTo[f]"
                    :type="f === 'secretKey' ? 'password' : 'text'"
                    autocomplete="off"
                    :data-testid="`elemental3-snapshot-s3-${ f }`"
                  >
                </label>
                <label class="e3-check">
                  <input
                    v-model="scheduleTo.skipTlsVerify"
                    type="checkbox"
                    data-testid="elemental3-snapshot-s3-skip-verify"
                  >
                  {{ t('elemental3.snapshots.s3.skipTlsVerify') }}
                </label>
                <label
                  class="e3-ca"
                  :class="{ 'text-error': !!caInvalid }"
                >{{ t(schedule.s3CaSecret ? 'elemental3.snapshots.s3.caReplace' : 'elemental3.snapshots.s3.ca') }}
                  <textarea
                    v-model="scheduleTo.caPem"
                    rows="4"
                    spellcheck="false"
                    placeholder="-----BEGIN CERTIFICATE-----"
                    data-testid="elemental3-snapshot-s3-ca"
                  />
                </label>
                <div
                  v-if="caInvalid"
                  class="text-error e3-small"
                  data-testid="elemental3-snapshot-s3-ca-invalid"
                >
                  {{ t(`elemental3.snapshots.s3.caInvalid.${ caInvalid }`) }}
                </div>
                <label
                  v-if="schedule.s3CaSecret"
                  class="e3-check"
                >
                  <input
                    v-model="scheduleTo.removeCa"
                    type="checkbox"
                    :disabled="!!caTyped"
                    data-testid="elemental3-snapshot-s3-ca-remove"
                  >
                  {{ t('elemental3.snapshots.s3.caRemove', { secret: schedule.s3CaSecret }) }}
                </label>
                <div class="text-muted e3-small">
                  {{ t('elemental3.snapshots.s3.caNote') }}
                </div>
                <div class="text-muted e3-small">
                  {{ t('elemental3.snapshots.s3.note') }}
                </div>
              </div>
              <button
                type="button"
                class="btn btn-sm bg-error"
                :disabled="!scheduleChanged || !!busy"
                data-testid="elemental3-snapshot-schedule-apply"
                @click="saveSchedule"
              >
                {{ t('elemental3.snapshots.scheduleApply') }}
              </button>
              <button
                type="button"
                class="btn btn-sm role-secondary"
                @click="editingSchedule = false"
              >
                {{ t('generic.cancel') }}
              </button>
              <div class="text-muted e3-small">
                {{ t('elemental3.snapshots.retentionNote') }}
              </div>
              <div class="text-muted e3-small">
                {{ t('elemental3.snapshots.scheduleNote') }}
              </div>
              <Banner
                v-if="snapshotsOnNodes"
                color="warning"
                data-testid="elemental3-schedule-snapshots-warning"
                :label="t('elemental3.snapshots.lostWithMachines', { count: snapshotsOnNodes })"
              />
            </template>
          </div>
          <div class="e3-setting">
            <button
              type="button"
              class="btn btn-sm role-secondary"
              :disabled="!rancherReady || !!busy || upgradeRunning || !!activeRestore || (snapshotJob && snapshotJob.state === 'running')"
              data-testid="elemental3-snapshot-now"
              @click="snapshotNow"
            >
              {{ t('elemental3.snapshots.now') }}
            </button>
            <span
              v-if="snapshotJob"
              class="ml-10"
              data-testid="elemental3-snapshot-job"
              :data-state="snapshotJob.state"
            >{{ t(`elemental3.snapshots.job.${ snapshotJob.state }`, { name: snapshotJob.name }) }}</span>
          </div>
          <!-- Restore from a snapshot: what cannot be done and why, the restore that runs, the last result -->
          <Banner
            v-if="restoreBlock === 'noController' || restoreBlock === 'noRight'"
            color="info"
            data-testid="elemental3-restore-unavailable"
            :data-reason="restoreBlock"
            :label="restoreBlockText"
          />
          <section
            v-else-if="restoreBlock === 'controlPlaneLost'"
            class="e3-panel e3-danger"
            data-testid="elemental3-restore-lost"
            :data-block="lostBlock"
          >
            <h4>{{ t('elemental3.restore.lost.title', { healthy: controlPlaneHealth.healthy, total: controlPlaneHealth.total }) }}</h4>
            <p>{{ t('elemental3.restore.lost.what') }}</p>
            <p
              v-if="lostBlockText"
              class="text-error"
              data-testid="elemental3-restore-lost-blocked"
            >
              {{ lostBlockText }}
            </p>
            <p
              v-if="classRebuildGap"
              class="text-error"
              data-testid="elemental3-lost-class-gap"
            >
              <b>{{ t('elemental3.restore.classGap.lost', classRebuildGap) }}</b>
            </p>
            <template v-if="lostBlock !== 'noS3Target' && lostBlock !== 'deleting'">
              <p
                v-if="snapshotRecord"
                data-testid="elemental3-lost-record-note"
              >
                {{ t('elemental3.restore.lost.recorded', { count: snapshotRecord.rows.length, time: short(snapshotRecord.at) }) }}
              </p>
              <p
                v-else
                data-testid="elemental3-lost-record-none"
              >
                {{ t('elemental3.restore.lost.noRecord') }}
              </p>
              <table
                v-if="snapshotRecord && snapshotRecord.rows.length"
                class="e3-table"
                data-testid="elemental3-lost-snapshots"
              >
                <thead>
                  <tr>
                    <th>{{ t('elemental3.snapshots.name') }}</th>
                    <th>{{ t('elemental3.snapshots.created') }}</th>
                    <th>{{ t('elemental3.snapshots.size') }}</th>
                    <th>{{ t('elemental3.snapshots.location') }}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="sn in snapshotRecord.rows"
                    :key="sn.name"
                    data-testid="elemental3-lost-snapshot"
                  >
                    <td>{{ sn.name }}</td>
                    <td>{{ short(sn.created) }}</td>
                    <td>{{ sizeOf(sn.size) }}</td>
                    <td>{{ sn.location }}</td>
                    <td class="e3-actions">
                      <button
                        type="button"
                        class="btn btn-sm role-secondary"
                        :disabled="!!busy || !!lostBlock || confirmLost === sn.name"
                        :title="lostBlockText"
                        data-testid="elemental3-lost-rebuild"
                        @click="openLost(sn.name)"
                      >
                        {{ t('elemental3.restore.lost.action') }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
              <div class="e3-setting">
                <label>{{ t('elemental3.restore.lost.other') }}
                  <input
                    v-model="lostOther"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    class="e3-restore-name"
                    data-testid="elemental3-lost-other-name"
                  >
                </label>
                <button
                  type="button"
                  class="btn btn-sm role-secondary ml-10"
                  :disabled="!!busy || !!lostBlock || !lostOtherValid"
                  data-testid="elemental3-lost-other-rebuild"
                  @click="openLost(lostOther)"
                >
                  {{ t('elemental3.restore.lost.action') }}
                </button>
                <div class="text-muted e3-small">
                  {{ t('elemental3.restore.lost.otherNote') }}
                </div>
              </div>
              <div
                v-if="lostCandidate"
                class="e3-panel e3-danger mb-0"
                data-testid="elemental3-lost-confirm"
              >
                <h4>{{ t('elemental3.restore.lost.confirm.title', { cluster: name, snapshot: lostCandidate.name }) }}</h4>
                <p>{{ lostCandidate.typed ? t('elemental3.restore.lost.confirm.typedName') : t('elemental3.restore.lost.confirm.fromRecord', { created: short(lostCandidate.created), location: lostCandidate.location }) }}</p>
                <ul>
                  <li><b>{{ t('elemental3.restore.lost.confirm.statement') }}</b></li>
                  <li><b>{{ lostCandidate.typed ? t('elemental3.restore.lost.confirm.lostTyped') : t('elemental3.restore.lost.confirm.lost', { created: short(lostCandidate.created) }) }}</b></li>
                  <li>{{ t('elemental3.restore.lost.confirm.deleted', { total: controlPlaneHealth.total }) }}</li>
                  <li>{{ t('elemental3.restore.lost.confirm.rebuilt') }}</li>
                  <li>{{ t('elemental3.restore.lost.confirm.workers') }}</li>
                  <li
                    v-if="lostReleaseBehind"
                    data-testid="elemental3-lost-release-behind"
                  >
                    <b>{{ t(lostReleaseBehind.created ? 'elemental3.restore.lost.confirm.releaseBehind' : 'elemental3.restore.lost.confirm.releaseBehindUnknown', lostReleaseBehind) }}</b>
                  </li>
                  <li
                    v-if="classRebuildGap"
                    class="text-error"
                    data-testid="elemental3-lost-confirm-class-gap"
                  >
                    <b>{{ t('elemental3.restore.classGap.confirm', classRebuildGap) }}</b>
                  </li>
                  <li>{{ t('elemental3.restore.lost.confirm.measured') }}</li>
                  <li>{{ t('elemental3.restore.lost.confirm.ifItFails') }}</li>
                </ul>
                <label>{{ t('elemental3.restore.confirm.type', { cluster: name }) }}
                  <input
                    v-model="restoreTyped"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    class="e3-restore-name"
                    data-testid="elemental3-lost-confirm-name"
                    @keyup.enter="startLostRestore"
                  >
                </label>
                <div class="mt-10">
                  <button
                    type="button"
                    class="btn bg-error"
                    :disabled="!!busy || !restoreConfirmed || !!lostBlock"
                    data-testid="elemental3-lost-confirm-apply"
                    @click="startLostRestore"
                  >
                    {{ t('elemental3.restore.lost.confirm.apply') }}
                  </button>
                  <button
                    type="button"
                    class="btn role-secondary ml-10"
                    data-testid="elemental3-lost-confirm-cancel"
                    @click="closeLost"
                  >
                    {{ t('generic.cancel') }}
                  </button>
                </div>
              </div>
            </template>
            <p class="text-muted e3-small mb-0">
              {{ t('elemental3.restore.lost.note') }}
            </p>
          </section>
          <section
            v-if="activeRestore"
            class="e3-panel e3-restore"
            data-testid="elemental3-restore-progress"
            :data-state="activeRestore.state"
            :data-phase="activeRestore.phase"
          >
            <h4>
              {{ t(activeRestore.rebuilding ? 'elemental3.restore.runningRebuild' : 'elemental3.restore.running', { snapshot: activeRestore.snapshot, source: restoreSourceText(activeRestore) }) }}
              <span
                class="badge-state ml-5"
                :class="stateColor(activeRestore.state)"
                data-testid="elemental3-restore-phase"
              >{{ activeRestore.phase || t('elemental3.restore.phase.requested') }}</span>
            </h4>
            <ol class="e3-phases">
              <li
                v-for="st in activeRestore.steps"
                :key="st.phase"
                data-testid="elemental3-restore-step"
                :data-phase="st.phase"
                :data-state="st.state"
              >
                <span
                  class="badge-state"
                  :class="stateColor(st.state)"
                >{{ t(`elemental3.progress.state.${ st.state }`) }}</span>
                <span class="e3-phase-title">{{ st.phase }}</span>
                <span class="text-muted">{{ restorePhaseText(st.phase, activeRestore.rebuilding) }}</span>
              </li>
            </ol>
            <p
              v-if="activeRestore.message"
              class="e3-waiting"
              data-testid="elemental3-restore-message"
            >
              {{ activeRestore.message }}
            </p>
            <Banner
              v-if="restoreNotPickedUp"
              color="warning"
              data-testid="elemental3-restore-not-picked-up"
            >
              <div>
                <p>{{ t('elemental3.restore.notPickedUp', { name: activeRestore.name, namespace }) }}</p>
                <button
                  type="button"
                  class="btn btn-sm role-secondary"
                  :disabled="!!busy"
                  data-testid="elemental3-restore-withdraw"
                  @click="withdrawRestore"
                >
                  {{ t('elemental3.restore.withdraw') }}
                </button>
              </div>
            </Banner>
            <table
              v-if="activeRestore.servers.length"
              class="e3-table"
              data-testid="elemental3-restore-servers"
            >
              <thead>
                <tr>
                  <th>{{ t('elemental3.restore.server') }}</th>
                  <th>{{ t('elemental3.restore.role') }}</th>
                  <th>{{ t('elemental3.restore.result') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="sv in activeRestore.servers"
                  :key="sv.name"
                  data-testid="elemental3-restore-server"
                  :data-state="sv.state"
                >
                  <td>{{ sv.name }}</td>
                  <td>{{ restoreRoleText(sv.role) }}</td>
                  <td>{{ sv.result || t('elemental3.restore.noReport') }}</td>
                </tr>
              </tbody>
            </table>
            <p
              class="text-muted e3-small mb-0"
              data-testid="elemental3-restore-small-print"
            >
              {{ restoreSmallPrint(activeRestore) }}
            </p>
          </section>
          <Banner
            v-else-if="lastRestore"
            :color="lastRestore.state === 'succeeded' ? 'success' : 'error'"
            data-testid="elemental3-restore-result"
            :data-state="lastRestore.state"
            :data-outcome="lastRestore.outcome"
          >
            <div>
              <p>
                <b>{{ t(`elemental3.restore.${ lastRestore.rebuilding ? 'finalRebuild' : 'final' }.${ lastRestore.state }`, { snapshot: lastRestore.snapshot, source: restoreSourceText(lastRestore) }) }}</b>
                <span class="text-muted">{{ t('elemental3.restore.finalTimes', { requested: short(lastRestore.requested), completed: short(lastRestore.completed), duration: restoreDuration(lastRestore) }) }}</span>
              </p>
              <p
                v-if="lastRestore.state === 'failed'"
                data-testid="elemental3-restore-outcome"
              >
                <b>{{ t(`elemental3.restore.outcome.${ lastRestore.outcome === 'unchanged' && lastRestore.rebuilding ? 'unchangedRebuild' : lastRestore.outcome }`) }}</b>
              </p>
              <p data-testid="elemental3-restore-result-message">
                {{ lastRestore.message }}
              </p>
              <ul
                v-if="lastRestore.state === 'failed' && lastRestore.started && lastRestore.servers.length"
                class="mb-0"
              >
                <li
                  v-for="sv in lastRestore.servers"
                  :key="sv.name"
                  data-testid="elemental3-restore-result-server"
                >
                  {{ sv.name }} ({{ restoreRoleText(sv.role) }}): {{ sv.result || t('elemental3.restore.noReport') }}
                </li>
              </ul>
            </div>
          </Banner>
          <Banner
            v-if="classRebuildGap && !controlPlaneLost"
            color="warning"
            data-testid="elemental3-restore-class-gap"
            :label="t('elemental3.restore.classGap.standing', classRebuildGap)"
          />
          <Banner
            v-if="activeRestore && (!rancherReady || snapshotsError)"
            color="info"
            data-testid="elemental3-restore-list-away"
            :label="t('elemental3.restore.listAway')"
          />
          <Banner
            v-else-if="!rancherReady"
            color="info"
            data-testid="elemental3-snapshots-away"
            :label="t(controlPlaneHealth && controlPlaneHealth.initialized && rancherCluster ? 'elemental3.snapshots.notReachable' : 'elemental3.snapshots.notImported')"
          />
          <Banner
            v-else-if="snapshotsError"
            color="warning"
            data-testid="elemental3-snapshots-error"
            :label="snapshotsError"
          />
          <table
            v-else
            class="e3-table"
            data-testid="elemental3-snapshots"
          >
            <thead>
              <tr>
                <th>{{ t('elemental3.snapshots.name') }}</th>
                <th>{{ t('elemental3.snapshots.node') }}</th>
                <th>{{ t('elemental3.snapshots.created') }}</th>
                <th>{{ t('elemental3.snapshots.size') }}</th>
                <th>{{ t('elemental3.snapshots.location') }}</th>
                <th>{{ t('elemental3.snapshots.state') }}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <template
                v-for="sn in snapshotList"
                :key="`${ sn.node }/${ sn.name }/${ sn.location }`"
              >
                <tr data-testid="elemental3-snapshot">
                  <td>{{ sn.name }}</td>
                  <td>{{ sn.node }}</td>
                  <td>{{ short(sn.created) }}</td>
                  <td>{{ sn.sizeText }}</td>
                  <td>{{ sn.location }}</td>
                  <td>{{ sn.error || (sn.ready ? t('elemental3.snapshots.ready') : t('elemental3.snapshots.notReady')) }}</td>
                  <td class="e3-actions">
                    <button
                      v-if="!restoreHidden"
                      type="button"
                      class="btn btn-sm role-secondary"
                      :disabled="!!busy || !!restoreBlock || !!restoreRowBlocks[snapshotKey(sn)] || confirmRestore === snapshotKey(sn)"
                      :title="restoreRowText(sn)"
                      data-testid="elemental3-snapshot-restore"
                      :data-block="restoreRowBlocks[snapshotKey(sn)] || restoreBlock"
                      @click="openRestore(sn)"
                    >
                      {{ t('elemental3.restore.action') }}
                    </button>
                    <template v-if="deletableSnapshots[sn.name]">
                      <span
                        v-if="snapshotDeleteStates[sn.name] === 'running'"
                        class="text-muted"
                        data-testid="elemental3-snapshot-deleting"
                      >{{ t('elemental3.snapshots.deleting') }}</span>
                      <template v-else-if="confirmSnapshotDelete === `${ sn.node }/${ sn.name }/${ sn.location }`">
                        <span class="mr-5">{{ t(deletableSnapshots[sn.name].inS3 ? (deletableSnapshots[sn.name].onNode ? 'elemental3.snapshots.deleteConfirmBoth' : 'elemental3.snapshots.deleteConfirmS3') : 'elemental3.snapshots.deleteConfirmNode', { node: deletableSnapshots[sn.name].node }) }}</span>
                        <button
                          type="button"
                          class="btn btn-sm bg-error"
                          :disabled="!!busy"
                          data-testid="elemental3-snapshot-delete-confirm"
                          @click="deleteSnapshot(sn.name)"
                        >
                          {{ t('elemental3.snapshots.delete') }}
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm role-secondary"
                          @click="confirmSnapshotDelete = ''"
                        >
                          {{ t('generic.cancel') }}
                        </button>
                      </template>
                      <template v-else>
                        <span
                          v-if="snapshotDeleteStates[sn.name] === 'failed'"
                          class="text-error mr-5"
                          data-testid="elemental3-snapshot-delete-failed"
                        >{{ t('elemental3.snapshots.deleteJobFailed') }}</span>
                        <button
                          type="button"
                          class="btn btn-sm role-secondary"
                          :disabled="!rancherReady || !!busy || upgradeRunning || !!activeRestore"
                          data-testid="elemental3-snapshot-delete"
                          @click="confirmSnapshotDelete = `${ sn.node }/${ sn.name }/${ sn.location }`; closeRestore()"
                        >
                          {{ t('elemental3.snapshots.delete') }}
                        </button>
                      </template>
                    </template>
                  </td>
                </tr>
                <tr
                  v-if="confirmRestore === snapshotKey(sn)"
                  class="e3-restore-confirm"
                >
                  <td colspan="7">
                    <div
                      class="e3-panel e3-danger mb-0"
                      data-testid="elemental3-restore-confirm"
                    >
                      <h4>{{ t('elemental3.restore.confirm.title', { cluster: name, snapshot: sn.name }) }}</h4>
                      <p>{{ t(sn.s3 ? 'elemental3.restore.confirm.fromS3' : 'elemental3.restore.confirm.fromNode', { created: short(sn.created), node: sn.node, location: sn.location }) }}</p>
                      <ul>
                        <li><b>{{ t('elemental3.restore.confirm.lost', { created: short(sn.created) }) }}</b></li>
                        <li>{{ t('elemental3.restore.confirm.apiAway') }}</li>
                        <li>{{ t('elemental3.restore.confirm.restarts') }}</li>
                        <li>{{ t('elemental3.restore.confirm.measured') }}</li>
                        <li>{{ t('elemental3.restore.confirm.ifItFails') }}</li>
                      </ul>
                      <label>{{ t('elemental3.restore.confirm.type', { cluster: name }) }}
                        <input
                          v-model="restoreTyped"
                          type="text"
                          autocomplete="off"
                          spellcheck="false"
                          class="e3-restore-name"
                          data-testid="elemental3-restore-confirm-name"
                          @keyup.enter="startRestore"
                        >
                      </label>
                      <div class="mt-10">
                        <button
                          type="button"
                          class="btn bg-error"
                          :disabled="!!busy || !restoreConfirmed || !!restoreBlock"
                          data-testid="elemental3-restore-confirm-apply"
                          @click="startRestore"
                        >
                          {{ t('elemental3.restore.confirm.apply') }}
                        </button>
                        <button
                          type="button"
                          class="btn role-secondary ml-10"
                          data-testid="elemental3-restore-confirm-cancel"
                          @click="closeRestore"
                        >
                          {{ t('generic.cancel') }}
                        </button>
                        <span
                          v-if="restoreBlock"
                          class="text-error ml-10"
                        >{{ restoreBlockText }}</span>
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
              <tr v-if="!snapshotList.length">
                <td colspan="7">
                  {{ t('elemental3.snapshots.none') }}
                </td>
              </tr>
            </tbody>
          </table>
          <p
            v-if="!restoreHidden && restoreBlock && restoreBlock !== 'controlPlaneLost'"
            class="text-muted"
            data-testid="elemental3-restore-blocked"
            :data-reason="restoreBlock"
          >
            {{ t('elemental3.restore.blocked', { why: restoreBlockText }) }}
          </p>
          <table
            v-if="restoreList.length > 1 || (restoreList.length === 1 && activeRestore)"
            class="e3-table"
            data-testid="elemental3-restore-history"
          >
            <thead>
              <tr>
                <th>{{ t('elemental3.restore.history') }}</th>
                <th>{{ t('elemental3.snapshots.name') }}</th>
                <th>{{ t('elemental3.restore.requestedAt') }}</th>
                <th>{{ t('elemental3.restore.endedAt') }}</th>
                <th>{{ t('elemental3.restore.result') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="r in restoreList.slice(0, 10)"
                :key="r.name"
                data-testid="elemental3-restore-history-row"
                :data-state="r.state"
              >
                <td>{{ r.name }}</td>
                <td>{{ r.snapshot }} ({{ t(`elemental3.restore.source.${ r.source === 's3' ? 's3' : 'local' }`) }})</td>
                <td>{{ short(r.requested) }}</td>
                <td>{{ short(r.completed) }}</td>
                <td>
                  {{ historyText(r) }}
                </td>
              </tr>
            </tbody>
          </table>
          <p class="text-muted e3-small">
            {{ t('elemental3.snapshots.note') }}
          </p>
          <p
            v-if="!restoreHidden"
            class="text-muted e3-small"
          >
            {{ t('elemental3.restore.note') }}
          </p>
          <p
            v-if="!restoreHidden && schedule.s3Config && !controlPlaneLost"
            class="text-muted e3-small"
            data-testid="elemental3-snapshot-record"
            :data-count="snapshotRecord ? snapshotRecord.rows.length : 0"
          >
            <template v-if="snapshotRecord">
              {{ t('elemental3.restore.record.kept', { count: snapshotRecord.rows.length, time: short(snapshotRecord.at) }) }}
            </template>
            <template v-else>
              {{ t('elemental3.restore.record.none') }}
            </template>
            <template v-if="canRecord === false">
              {{ t('elemental3.restore.record.cannot') }}
            </template>
            <span
              v-if="recordError"
              class="text-error"
            >{{ t('elemental3.restore.record.failed', { error: recordError }) }}</span>
          </p>
        </Tab>

        <Tab
          name="components"
          :label="t('elemental3.components.title')"
          :weight="3.4"
        >
          <Banner
            v-if="!rancherReady"
            color="info"
            data-testid="elemental3-components-away"
            :label="t(componentsAwayKey)"
          />
          <Banner
            v-else-if="helmChartsError"
            color="warning"
            data-testid="elemental3-components-error"
            :label="helmChartsError"
          />
          <template v-else>
            <Banner
              v-if="configureBlock"
              color="info"
              data-testid="elemental3-components-blocked"
              :data-reason="configureBlock"
              :label="t(`elemental3.components.blocked.${ configureBlock }`, { version: release && release.spec ? release.spec.version : '' }, true)"
            />
            <Banner
              v-if="configureBlock === 'upgradeRunning' && chartWaitUnreported"
              color="warning"
              data-testid="elemental3-components-old-lcm"
              :label="t('elemental3.components.correction.oldLcmWait', { lcm: lcmChartVersion, needed: chartReportLcm }, true)"
            />
            <div
              v-if="!configureBlock && chartFix && chartFix.upgrade"
              data-testid="elemental3-components-correction"
              :data-chart="chartFix.chart"
              :data-phase="chartFix.phase"
            >
              <Banner
                color="warning"
                :label="t('elemental3.components.correction.title', { version: release.spec.version, phase: t(`elemental3.release.phase.${ chartFix.phase }`, {}, true), chart: chartFix.chart, hasChart: chartFix.chart && componentList.some((c) => c.chart === chartFix.chart) ? 'yes' : 'no' }, true)"
              />
              <div
                v-if="!componentList.some((c) => c.chart === chartFix.chart)"
                class="text-error e3-small mb-10"
                data-testid="elemental3-components-correction-unnamed"
              >
                {{ t('elemental3.components.correction.unnamed', { message: chartFix.message }, true) }}
              </div>
            </div>
            <div
              v-if="componentChange.state !== 'none'"
              class="e3-setting"
              data-testid="elemental3-components-change"
              :data-state="componentChange.state"
            >
              <span
                class="badge-state mr-5"
                :class="stateColor(componentChange.state)"
              >{{ t(`elemental3.components.state.${ componentChange.state }`) }}</span>
              <span>{{ t(`elemental3.components.change.${ componentChange.state }`) }}</span>
              <div
                v-if="componentChange.message"
                :class="componentChange.state === 'failed' ? 'text-error' : 'text-muted'"
                data-testid="elemental3-components-message"
              >
                {{ componentChange.message }}
              </div>
            </div>
            <table
              class="e3-table"
              data-testid="elemental3-components"
            >
              <thead>
                <tr>
                  <th>{{ t('elemental3.components.chart') }}</th>
                  <th>{{ t('elemental3.components.version') }}</th>
                  <th>{{ t('elemental3.components.namespace') }}</th>
                  <th>{{ t('elemental3.components.custom') }}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <template
                  v-for="c in componentList"
                  :key="c.chart"
                >
                  <tr
                    data-testid="elemental3-component"
                    :data-chart="c.chart"
                  >
                    <td>{{ c.chart }}</td>
                    <td>{{ c.version }}</td>
                    <td>{{ c.namespace }}</td>
                    <td data-testid="elemental3-component-custom">
                      <textarea
                        v-if="valuesEditable"
                        :value="valuesChart === c.chart ? valuesText : c.customText"
                        :rows="valuesChart === c.chart ? 10 : Math.min(10, Math.max(2, c.customText.split('\n').length + 1))"
                        spellcheck="false"
                        class="e3-values-input"
                        :placeholder="t('elemental3.components.typeHere', { chart: c.chart })"
                        :disabled="!!busy || (!!valuesChart && valuesChart !== c.chart)"
                        :aria-label="t('elemental3.components.yours', { chart: c.chart })"
                        data-testid="elemental3-component-values"
                        @input="typeValues(c, $event.target.value)"
                      />
                      <template v-else>
                        <pre
                          v-if="c.customText"
                          class="e3-values"
                        >{{ c.customText }}</pre>
                        <span
                          v-else
                          class="text-muted"
                        >{{ t('elemental3.components.noCustom') }}</span>
                      </template>
                      <div
                        v-if="c.secret"
                        class="text-muted e3-small"
                      >
                        {{ t('elemental3.components.fromSecret', { secret: c.secret }) }}
                      </div>
                      <div
                        v-if="chartFix && chartFix.chart === c.chart"
                        class="text-error e3-small mt-5"
                        data-testid="elemental3-component-chart-error"
                      >
                        <b>{{ t('elemental3.components.correction.chartError', { chart: c.chart }, true) }}</b>
                        {{ chartFix.message }}
                      </div>
                    </td>
                    <td class="e3-actions">
                      <button
                        v-if="valuesChart === c.chart"
                        type="button"
                        class="btn btn-sm role-primary"
                        :disabled="valuesState !== 'ready' || !!busy || !!configureBlock"
                        data-testid="elemental3-component-apply"
                        @click="applyValues"
                      >
                        {{ t(chartFix && chartFix.upgrade ? 'elemental3.components.correction.apply' : 'elemental3.components.apply') }}
                      </button>
                    </td>
                  </tr>
                  <tr
                    v-if="valuesChart === c.chart"
                    data-testid="elemental3-component-form"
                  >
                    <td colspan="5">
                      <div
                        v-if="typedValues.error"
                        class="text-error"
                        data-testid="elemental3-component-values-invalid"
                      >
                        {{ t(`elemental3.components.invalid.${ typedValues.error }`, { detail: typedValues.detail }, true) }}
                      </div>
                      <template v-else>
                        <b>{{ t('elemental3.components.reviewTitle', { chart: c.chart }) }}</b>
                        <pre
                          class="e3-values e3-diff"
                          data-testid="elemental3-component-diff"
                        ><span
                          v-for="(l, i) in valuesDiff"
                          :key="i"
                          :class="l.op === '+' ? 'e3-diff-add' : (l.op === '-' ? 'e3-diff-del' : '')"
                        >{{ l.op }} {{ l.text }}
</span><span v-if="!valuesDiff.length">{{ t('elemental3.components.noCustom') }}</span></pre>
                        <p
                          class="mb-5"
                          data-testid="elemental3-component-state"
                          :data-state="valuesState"
                        >
                          <template v-if="valuesState === 'ready'">
                            <template v-if="chartFix && chartFix.upgrade">
                              {{ t(typedValues.values ? 'elemental3.components.correction.reviewWhat' : 'elemental3.components.correction.reviewRemove', { chart: c.chart, version: release.spec.version }, true) }}
                            </template>
                            <template v-else>
                              {{ t(typedValues.values ? 'elemental3.components.reviewWhat' : 'elemental3.components.reviewRemove', { chart: c.chart, version: c.version }) }}
                            </template>
                          </template>
                          <template v-else>
                            {{ t(`elemental3.components.check.${ valuesState }`) }}
                          </template>
                        </p>
                      </template>
                      <Banner
                        v-if="valuesState === 'refused'"
                        color="error"
                        data-testid="elemental3-component-refused"
                        :label="chartFix && chartFix.upgrade ? correctionRefused(valuesDryRun) : t('elemental3.components.refused', { error: valuesDryRun }, true)"
                      />
                      <Banner
                        v-if="c.lifecycleManager"
                        color="warning"
                        :label="t('elemental3.components.lifecycleManager')"
                      />
                      <div class="mt-5">
                        <button
                          type="button"
                          class="btn btn-sm role-secondary"
                          data-testid="elemental3-component-cancel"
                          @click="closeValues"
                        >
                          {{ t('generic.cancel') }}
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm role-tertiary"
                          data-testid="elemental3-component-effective-toggle"
                          @click="valuesEffective = !valuesEffective"
                        >
                          {{ t(valuesEffective ? 'elemental3.components.hideEffective' : 'elemental3.components.showEffective') }}
                        </button>
                      </div>
                      <div
                        v-if="valuesEffective"
                        data-testid="elemental3-component-effective"
                      >
                        <div class="text-muted e3-small mt-5">
                          {{ t('elemental3.components.effectiveNote') }}
                        </div>
                        <pre class="e3-values">{{ c.effectiveText || t('elemental3.components.noEffective') }}</pre>
                      </div>
                      <div class="text-muted e3-small mt-5">
                        {{ t('elemental3.components.editNote') }}
                      </div>
                    </td>
                  </tr>
                </template>
                <tr v-if="!componentList.length">
                  <td colspan="5">
                    {{ t(helmCharts === null ? 'elemental3.components.loading' : 'elemental3.components.none') }}
                  </td>
                </tr>
              </tbody>
            </table>
          </template>
          <p class="text-muted e3-small">
            {{ t('elemental3.components.note') }}
          </p>
        </Tab>

        <Tab
          v-if="sections.conditions"
          name="conditions"
          :label="t('elemental3.conditions.title')"
          :weight="3"
        >
          <table
            class="e3-table"
            data-testid="elemental3-conditions"
          >
            <thead>
              <tr>
                <th>{{ t('elemental3.conditions.object') }}</th>
                <th>{{ t('elemental3.conditions.type') }}</th>
                <th>{{ t('elemental3.conditions.status') }}</th>
                <th>{{ t('elemental3.conditions.reason') }}</th>
                <th>{{ t('elemental3.conditions.message') }}</th>
                <th>{{ t('elemental3.conditions.since') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(c, i) in conditionList"
                :key="i"
              >
                <td>{{ c.kind }} {{ c.name }}</td>
                <td>{{ c.type }}</td>
                <td>{{ c.status }}</td>
                <td>{{ c.reason }}</td>
                <td>{{ c.message }}</td>
                <td>{{ short(c.lastTransitionTime) }}</td>
              </tr>
            </tbody>
          </table>
        </Tab>

        <Tab
          v-if="sections.events"
          name="events"
          :label="t('elemental3.events.title')"
          :weight="2"
        >
          <Banner
            v-if="denied.events"
            color="warning"
            data-testid="elemental3-events-denied"
            :label="t('elemental3.rights.missing', { right: denied.events })"
          />
          <table
            v-else
            class="e3-table"
            data-testid="elemental3-events"
          >
            <thead>
              <tr>
                <th>{{ t('elemental3.events.time') }}</th>
                <th>{{ t('elemental3.events.type') }}</th>
                <th>{{ t('elemental3.events.reason') }}</th>
                <th>{{ t('elemental3.events.object') }}</th>
                <th>{{ t('elemental3.events.message') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(e, i) in eventList"
                :key="i"
              >
                <td>{{ short(e.time) }}</td>
                <td>{{ e.type }}</td>
                <td>{{ e.reason }}</td>
                <td>{{ e.object }}</td>
                <td>{{ e.message }}</td>
              </tr>
              <tr v-if="!eventList.length">
                <td colspan="5">
                  {{ t('elemental3.events.none') }}
                </td>
              </tr>
            </tbody>
          </table>
          <p class="text-muted e3-small">
            {{ t('elemental3.events.note') }}
          </p>
        </Tab>
      </Tabbed>
    </template>
  </div>
</template>

<style lang="scss" scoped>
.elemental3-detail {
  .e3-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 20px;
    margin-bottom: 15px;

    > div:first-child {
      flex: 1 1 auto;
    }
  }
  .e3-actions {
    display: flex;
    flex: 0 1 auto;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 10px;
    align-items: center;
  }
  .e3-panel {
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    padding: 15px;
    margin-bottom: 20px;
  }
  .e3-danger {
    border-color: var(--error);
  }
  .e3-restore-confirm > td {
    white-space: normal;
  }
  .e3-restore-name {
    display: block;
    width: 100%;
    max-width: 420px;
    margin-top: 5px;
  }
  .e3-waiting {
    font-size: 15px;
    margin: 5px 0 10px 0;
  }
  .e3-phases {
    list-style: none;
    padding: 0;
    margin: 0 0 10px 0;

    li {
      display: flex;
      gap: 10px;
      align-items: baseline;
      padding: 4px 0;
      flex-wrap: wrap;
    }
    .e3-phase-title {
      font-weight: bold;
      min-width: 190px;
    }
    .e3-phase-message {
      flex-basis: 100%;
      padding-left: 100px;
    }
    .badge-state {
      min-width: 90px;
      text-align: center;
    }
  }
  .e3-rollout {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 20px;

    .e3-number {
      width: 70px;
      margin-left: 5px;
    }

    p {
      flex-basis: 100%;
    }
  }

  .e3-upgrade-percent {
    display: flex;
    align-items: center;
    gap: 10px;

    .e3-bar {
      flex: 0 0 240px;
      height: 10px;
      border-radius: 5px;
      background: var(--border);
      overflow: hidden;
    }

    .e3-bar-fill {
      height: 100%;
      background: var(--success);
    }
  }

  .e3-checks {
    list-style: none;
    padding: 0;
    margin: 0 0 5px 0;

    li {
      padding: 2px 0;
    }
  }
  .e3-readiness {
    border-left: 4px solid var(--border);
    padding: 6px 12px;

    &.e3-readiness-waiting {
      border-left-color: var(--info);
      background: var(--info-banner-bg);
    }
    &.e3-readiness-unknown {
      border-left-color: var(--warning);
      background: var(--warning-banner-bg);
    }
    &.e3-readiness-ready {
      border-left-color: var(--success);
    }
    .e3-readiness-title {
      font-size: 15px;
      margin-bottom: 4px;
    }
    .e3-checks {
      margin-bottom: 0;
    }
  }
  .e3-version {
    font-size: 22px;
    font-weight: bold;
  }
  .e3-small {
    font-size: 12px;
  }
  .e3-pool-settings {
    margin: 10px 0 20px 0;
  }
  .e3-setting {
    margin: 8px 0;

    label {
      margin-right: 10px;
    }
    input {
      width: 110px;
      display: inline-block;
      margin: 0 6px;
    }
    input.e3-labels-input {
      width: 420px;
      max-width: 100%;
    }
    select {
      display: inline-block;
      width: auto;
      margin: 0 6px;
    }
  }
  .e3-s3 {
    margin: 8px 0;

    label {
      display: inline-block;
    }
    input[type=text], input[type=password] {
      width: 170px;
    }
  }
  .e3-check input {
    width: auto;
    margin: 0 4px 0 0;
  }
  .e3-ca {
    display: block !important;
    margin-top: 6px;

    textarea {
      display: block;
      margin-top: 4px;
      width: 560px;
      max-width: 100%;
      font-family: monospace;
      font-size: 12px;
    }
  }
  .e3-values {
    margin: 0;
    padding: 6px 8px;
    max-height: 320px;
    overflow: auto;
    font-size: 12px;
    background: var(--box-bg);
    border: 1px solid var(--border);
    border-radius: 3px;
    white-space: pre;
  }
  .e3-values-label {
    display: block;
  }
  .e3-values-input {
    display: block;
    width: 100%;
    font-family: monospace;
    font-size: 12px;
  }
  .e3-diff {
    margin: 6px 0;

    .e3-diff-add {
      color: var(--success);
    }
    .e3-diff-del {
      color: var(--error);
    }
  }
  .e3-panel select {
    display: inline-block;
    width: auto;
    margin: 0 6px;
  }
  .e3-resize {
    margin-top: 6px;

    label {
      margin-right: 10px;
    }
    input {
      width: 70px;
      display: inline-block;
      margin-left: 4px;
      padding: 3px 6px;
    }
    .btn {
      margin-right: 6px;
    }
  }
  .e3-nowrap {
    white-space: nowrap;
  }
  .e3-desired {
    display: inline-block;
    min-width: 30px;
    text-align: center;
    font-weight: bold;
  }
  .badge-state {
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 12px;
    font-weight: normal;
    vertical-align: middle;
  }
  .e3-table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 10px;

    th, td {
      text-align: left;
      padding: 6px 8px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      color: var(--muted);
      font-weight: normal;
    }
  }
}
</style>
