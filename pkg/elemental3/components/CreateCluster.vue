<script>
import CruResource from '@shell/components/CruResource';
import Loading from '@shell/components/Loading';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import UnitInput from '@shell/components/form/UnitInput';
import { Checkbox } from '@components/Form/Checkbox';
import { LabeledInput } from '@components/Form/LabeledInput';
import { Banner } from '@components/Banner';
import { MANAGEMENT, NAMESPACE } from '@shell/config/types';
import { _CREATE } from '@shell/config/query-params';
import {
  API, buildObjects, cloudConfigRequest, cloudConfigText, collectionPath, defaultValues, validate
} from '../lib/objects';
import {
  NODE_IMAGE_TYPE, PREREQUISITES, endpointAccessReviews, loadBalancerRight, harvesterBase, imageOptions, keyPairOptions, namespaceOptions,
  networkOptions, nodeImageOptions, errorText
} from '../lib/harvester';
import { DETAIL_ROUTE, BLANK_CLUSTER } from '../product';
import { CATALOG_PATH, catalogOptions } from '../lib/catalog';
import { manifestRef } from '../lib/release';
import { requestOptions } from '../lib/request';
import { makeIdentity } from '../lib/credential';
import {
  CLASS_API, CLASS_CREATE, TEMPLATE_NAMESPACE, buildClassObjects, classOptions, fixedField, needsCloudConfig, withFixedValues
} from '../lib/topology';
import { plainTextMixin } from '../lib/text';

const MGMT_API = '/k8s/clusters/local';
const PLACEHOLDER_UID = '00000000-0000-0000-0000-000000000000';

/**
 * Create form for an Elemental 3 cluster on Harvester.
 *
 * It only writes objects (the Cluster API objects and the identity Secret) with the rights of the
 * logged-in user. Everything that happens afterwards is done by the controllers on the management
 * cluster (Cluster API, CAPRKE2, CAPHV, Rancher Turtles).
 */
export default {
  name: 'Elemental3CreateCluster',

  // C60: texts as plain text; Vue escapes them once (lib/text.ts)
  mixins: [plainTextMixin],

  emits: ['update:value'],

  components: {
    CruResource, Loading, LabeledSelect, LabeledInput, UnitInput, Banner, Checkbox
  },

  props: {
    mode: {
      type:    String,
      default: _CREATE,
    },
    // The provisioning.cattle.io.cluster model of the surrounding page. Not saved by this form.
    value: {
      type:    Object,
      default: () => ({}),
    },
  },

  async fetch() {
    const store = this.$store;

    try {
      this.mgmtClusters = await store.dispatch('management/findAll', { type: MANAGEMENT.CLUSTER });
    } catch (e) {
      this.mgmtClusters = [];
    }

    // The release catalog says which Kubernetes version a release contains: an image that names its release needs
    // no second annotation for it. Without a catalog (not installed, not readable) the version is asked for.
    try {
      const res = await store.dispatch('management/request', requestOptions('get', `/k8s/clusters/local${ CATALOG_PATH }`));
      const map = {};

      catalogOptions(res?.items || res?.data || []).forEach((o) => {
        if (o.kubernetes) {
          map[manifestRef(o)] = o.kubernetes;
        }
      });
      this.catalogKubernetes = map;
    } catch (e) {
      this.catalogKubernetes = {};
    }

    try {
      const all = await store.dispatch('management/findAll', { type: NAMESPACE });

      this.mgmtNamespaces = (all || []).map((n) => n.metadata?.name).filter((n) => !!n);
    } catch (e) {
      this.mgmtNamespaces = [];
    }

    if (store.getters['management/schemaFor'](NODE_IMAGE_TYPE)) {
      this.operatorInstalled = true;
      try {
        this.nodeImages = await store.dispatch('management/findAll', { type: NODE_IMAGE_TYPE });
      } catch (e) {
        this.nodeImages = [];
      }
    }

    // Who is creating: Rancher's id of the logged-in user, for the creator annotation on the Cluster
    try {
      const me = await store.dispatch('rancher/request', requestOptions('get', '/v3/users?me=true'));

      this.form.creatorId = me?.data?.[0]?.id || '';
    } catch (e) {
      this.form.creatorId = '';
    }

    if (this.harvesterClusterOptions.length === 1) {
      this.harvesterClusterId = this.harvesterClusterOptions[0].value;
    }
  },

  data() {
    return {
      form:               defaultValues(),
      harvesterClusterId: '',
      releaseKey:         '',
      mgmtClusters:       [],
      mgmtNamespaces:     [],
      operatorInstalled:  false,
      nodeImages:         [],
      // manifest reference -> Kubernetes version, from the release catalog on the management cluster ({} when it cannot be read)
      catalogKubernetes:  {},
      harvester:          {
        loading: false, namespaces: [], images: [], networks: [], keyPairs: []
      },
      harvesterError:     '',
      // Whether the user's Harvester account may create and delete load balancers in the VM namespace:
      // allowed, denied or unknown (the question could not be asked)
      lbRight:            'unknown',
      // Until the user edits a worker size, a new worker pool takes the control plane sizes
      workerSizesEdited:  false,
      // Create from a template: the ClusterClasses that could be listed (namespace -> classes), and the chosen one ('' = none:
      // the objects are written one by one, as before)
      classesByNamespace: {},
      templateKey:        '',
      errors:             [],
    };
  },

  computed: {
    doneRoute() {
      return {
        name:   'c-cluster-product-resource',
        params: {
          cluster: '_', product: 'manager', resource: 'provisioning.cattle.io.cluster'
        },
      };
    },

    harvesterClusterOptions() {
      return (this.mgmtClusters || [])
        .filter((c) => c.status?.provider === 'harvester')
        .map((c) => ({ label: c.nameDisplay || c.spec?.displayName || c.id, value: c.id }));
    },

    /** What is missing on the management cluster, as translated sentences. Empty when all is there. */
    missingPrerequisites() {
      const schemaFor = this.$store.getters['management/schemaFor'];
      const out = [];

      PREREQUISITES.forEach((p) => {
        const schema = schemaFor(p.type);
        const canCreate = !!schema && (schema.collectionMethods || []).some((m) => `${ m }`.toLowerCase() === 'post');

        if (!canCreate) {
          out.push(this.t('elemental3.prerequisites.missing', { what: this.t(`elemental3.prerequisites.${ p.provider }`), kind: p.kind }));
        }
      });

      return out;
    },

    namespaceOptions() {
      const out = [...this.mgmtNamespaces];

      if (!out.includes(this.form.namespace)) {
        out.unshift(this.form.namespace);
      }

      return out.sort();
    },

    releaseOptions() {
      const fromOperator = nodeImageOptions(this.nodeImages, this.form.vmNamespace).map((o) => ({
        info:  o.value,
        value: o.value.image,
        label: this.t('elemental3.releaseOption.nodeImage', { release: o.release, version: o.value.kubernetesVersion }),
      }));
      const known = fromOperator.map((o) => o.value);
      const plain = imageOptions(this.harvester.images, (manifest) => this.catalogKubernetes[manifest] || '')
        .filter((o) => !known.includes(o.value.image))
        .map((o) => ({
          info:  o.value,
          value: o.value.image,
          label: o.value.verified ? this.t('elemental3.releaseOption.annotatedImage', {
            release: o.release, version: o.value.kubernetesVersion, name: o.name
          }) : (o.value.releaseManifest ? this.t('elemental3.releaseOption.releaseImage', { release: o.release, name: o.name }) : this.t('elemental3.releaseOption.image', { name: o.name })),
        }));

      return [...fromOperator, ...plain];
    },

    release() {
      return this.releaseOptions.find((o) => o.value === this.releaseKey)?.info || null;
    },

    // Asked only when nothing says which RKE2 the selected image contains
    needsKubernetesVersion() {
      return !!this.release && !this.release.verified;
    },

    // Advanced: a typed control plane address (kube-vip) instead of the Harvester load balancer
    fixedAddress: {
      get() {
        return this.form.endpointMode === 'address';
      },
      set(on) {
        this.form.endpointMode = on ? 'address' : 'loadBalancer';
      },
    },

    detailRoute() {
      return {
        name:   DETAIL_ROUTE,
        params: {
          cluster: BLANK_CLUSTER, namespace: this.form.namespace, id: this.form.name
        },
      };
    },

    vmNamespaceOptions() {
      return namespaceOptions(this.harvester.namespaces);
    },

    networkOptionsList() {
      return networkOptions(this.harvester.networks);
    },

    keyPairOptionsList() {
      return keyPairOptions(this.harvester.keyPairs, this.form.vmNamespace);
    },

    /** The templates on offer for the chosen namespace; [] when the switch is off or no class can be listed */
    templates() {
      if (!CLASS_CREATE) {
        return [];
      }
      const all = [...(this.classesByNamespace[TEMPLATE_NAMESPACE] || []), ...(this.form.namespace === TEMPLATE_NAMESPACE ? [] : this.classesByNamespace[this.form.namespace] || [])];

      return classOptions(all, this.form.namespace);
    },

    templateOptions() {
      return [{ label: this.t('elemental3.template.none'), value: '' }, ...this.templates.map((o) => ({ label: o.namespace === this.form.namespace ? this.t('elemental3.template.own', { title: o.title }, true) : o.title, value: o.key }))];
    },

    /** The chosen template; null when the objects are written one by one */
    template() {
      return this.templates.find((o) => o.key === this.templateKey) || null;
    },

    templateProblems() {
      return (this.template?.problems || []).map((p) => this.t(`elemental3.template.unusable.${ p.code }`, p.params || {}, true));
    },

    /** What the template decides, as the names of the form's fields, for the note under the choice */
    templateFixes() {
      if (!this.template) {
        return [];
      }
      const names = {
        vmNamespace: 'vmNamespace', image: 'release', network: 'network', sshKeyPair: 'sshKeyPair', cpu: 'cpu', memory: 'memory', disk: 'disk'
      };

      return Object.keys(this.template.fixed).map((field) => {
        const f = this.template.fixed[field];
        const [a, b] = field.split('.');
        let label;

        if (b) {
          label = `${ this.t(`elemental3.sections.${ a }`) }: ${ this.t(`elemental3.fields.${ names[b] }`) }`;
        } else if (names[a]) {
          label = this.t(`elemental3.fields.${ names[a] }`);
        } else {
          label = this.t(`elemental3.template.field.${ a }`);
        }

        return f.known && typeof f.value !== 'object' ? `${ label } = ${ f.value }` : label;
      });
    },

    /** The values that are written: the form's, with what the template fixes to a known value */
    effective() {
      return withFixedValues(this.form, this.template);
    },

    validationErrors() {
      const labels = {
        name:                this.t('elemental3.fields.name'),
        namespace:           this.t('elemental3.fields.namespace'),
        vmNamespace:         this.t('elemental3.fields.vmNamespace'),
        image:               this.t('elemental3.fields.release'),
        kubernetesVersion:   this.t('elemental3.fields.kubernetesVersion'),
        network:             this.t('elemental3.fields.network'),
        sshKeyPair:          this.t('elemental3.fields.sshKeyPair'),
        controlPlaneHost:    this.t('elemental3.fields.controlPlaneHost'),
        'registry.endpoint': this.t('elemental3.registry.endpoint'),
        'registry.username': this.t('elemental3.registry.username'),
        'registry.keep':     this.t('elemental3.registry.keep'),
      };
      const poolLabel = (field) => {
        const [pool, f] = field.split('.');

        return `${ this.t(`elemental3.sections.${ pool }`) }: ${ this.t(`elemental3.fields.${ f }`) }`;
      };

      // What the template decides is not the user's to get right
      // A template that fixes the Kubernetes version and leaves the image open: the chosen image must contain that version
      const mismatch = this.template?.version && !this.fixed('image') && this.release?.kubernetesVersion && this.release.kubernetesVersion !== this.template.version ? [this.t('elemental3.template.versionMismatch', { version: this.template.version, image: this.release.kubernetesVersion }, true)] : [];

      return [
        ...this.templateProblems,
        ...mismatch,
        ...validate(this.effective).filter((e) => !fixedField(this.template, e.field)).map((e) => this.t(`elemental3.validation.${ e.code }`, { field: labels[e.field] || poolLabel(e.field), ...(e.params || {}) })),
      ];
    },

    // The prerequisite banner does not block the button: which kinds the user may create in the chosen
    // namespace is only known for certain from the dry run that Create starts with.
    canCreate() {
      return !!this.harvesterClusterId && this.validationErrors.length === 0;
    },
  },

  watch: {
    harvesterClusterId: {
      handler(neu) {
        this.form.harvesterClusterId = neu || '';
        if (neu) {
          this.loadHarvester(neu);
        }
      },
      immediate: true,
    },

    releaseKey() {
      const neu = this.release;

      this.form.image = neu?.image || '';
      this.form.releaseManifest = neu?.releaseManifest || '';
      this.form.kubernetesVersion = neu?.kubernetesVersion || '';
    },

    // Same as adding a second pool in Rancher's Harvester form: it starts as a copy of the first one
    'form.workers.count'(neu, old) {
      if (!old && neu > 0 && !this.workerSizesEdited) {
        const { cpu, memory, disk } = this.form.controlPlane;

        Object.assign(this.form.workers, {
          cpu, memory, disk
        });
      }
    },

    'form.namespace': {
      handler(neu) {
        this.loadClasses(neu);
      },
      immediate: true,
    },

    // A template that is not on offer for the namespace any more is not kept
    templates(neu) {
      if (this.templateKey && !neu.some((o) => o.key === this.templateKey)) {
        this.templateKey = '';
      }
    },

    // What the template fixes to a known value is put into the form, so that everything that follows a field
    // (the key pairs of a namespace, the question about the load balancer) follows the template's value
    templateKey() {
      if (this.template) {
        Object.assign(this.form, withFixedValues(this.form, this.template));
      }
    },

    'form.vmNamespace'() {
      this.detectEndpointMode();
      // Key pairs are namespaced: keep the selection only if it still applies, and preselect a single choice
      const options = this.keyPairOptionsList.map((o) => o.value);

      if (!options.includes(this.form.sshKeyPair)) {
        this.form.sshKeyPair = options.length === 1 ? options[0] : '';
      }
    },
  },

  methods: {
    async loadHarvester(clusterId) {
      const base = harvesterBase(clusterId);
      const get = (type) => this.send('get', `${ base }/${ type }`);

      this.harvester.loading = true;
      this.harvesterError = '';

      const [namespaces, images, networks, keyPairs] = await Promise.allSettled([
        get('namespaces'),
        get('harvesterhci.io.virtualmachineimages'),
        get('k8s.cni.cncf.io.network-attachment-definitions'),
        get('harvesterhci.io.keypairs'),
      ]);
      const failed = [namespaces, images, networks, keyPairs].find((r) => r.status === 'rejected');

      if (failed) {
        const cluster = this.harvesterClusterOptions.find((o) => o.value === clusterId)?.label || clusterId;

        this.harvesterError = this.t('elemental3.prerequisites.harvesterError', { cluster, error: errorText(failed.reason) });
      }

      const data = (r) => (r.status === 'fulfilled' ? r.value?.data || [] : []);

      this.harvester = {
        loading:    false,
        namespaces: data(namespaces),
        images:     data(images),
        networks:   data(networks),
        keyPairs:   data(keyPairs),
      };

      // A single choice is preselected, as Rancher does for a single cloud credential
      if (this.vmNamespaceOptions.length === 1) {
        this.form.vmNamespace = this.vmNamespaceOptions[0].value;
      }
      if (this.networkOptionsList.length === 1) {
        this.form.network = this.networkOptionsList[0].value;
      }
    },

    /**
     * The control plane gets a Harvester load balancer, created by the Harvester provider with a
     * kubeconfig of the logged-in user. The form asks Harvester whether that user may create and delete
     * load balancers in the VM namespace, and only warns: the choice stays with the user.
     */
    async detectEndpointMode() {
      const clusterId = this.harvesterClusterId;
      const vmNamespace = this.form.vmNamespace;

      if (!clusterId || !vmNamespace) {
        return;
      }
      const url = `/k8s/clusters/${ clusterId }/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`;
      const answers = await Promise.all(endpointAccessReviews(vmNamespace).map(async(r) => {
        try {
          const res = await this.send('post', url, {
            apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: r.spec
          });

          return res?.status?.allowed === true;
        } catch (e) {
          return null;
        }
      }));

      if (clusterId !== this.harvesterClusterId || vmNamespace !== this.form.vmNamespace) {
        return;
      }
      this.lbRight = loadBalancerRight(answers);
    },

    // Every request of the form: a 401 from another cluster must not log the user out (lib/request.ts)
    send(method, url, data) {
      return this.$store.dispatch('management/request', requestOptions(method, url, data));
    },

    request(method, path, data) {
      return this.send(method, `${ MGMT_API }${ path }`, data);
    },

    describe(o) {
      return {
        kind: o.api.kind, name: o.object.metadata.name, namespace: o.object.metadata.namespace
      };
    },

    /** Asks the API server to validate and authorise every object without storing anything. */
    /**
     * The ClusterClasses of the template namespace and of the chosen namespace. A namespace that cannot be listed
     * (no such namespace, no right) has none: the form then simply offers no template from there.
     */
    async loadClasses(namespace) {
      if (!CLASS_CREATE) {
        return;
      }
      for (const ns of [TEMPLATE_NAMESPACE, namespace]) {
        if (!ns || this.classesByNamespace[ns]) {
          continue;
        }
        let items = [];

        try {
          items = (await this.request('get', collectionPath(CLASS_API, ns)))?.items || [];
        } catch (e) {
          items = [];
        }
        this.classesByNamespace = { ...this.classesByNamespace, [ns]: items };
      }
    },

    /** Whether the chosen template decides a field: it is then not shown */
    fixed(field) {
      return fixedField(this.template, field);
    },

    /** The objects to write: one Cluster and its Secrets from a template, else the objects one by one */
    build(opts) {
      return this.template ? buildClassObjects(this.effective, opts, this.template) : buildObjects(this.form, opts);
    },

    async dryRun() {
      const objects = this.build({
        kubeconfig: 'dry-run', cloudConfig: 'dry-run', clusterUid: PLACEHOLDER_UID
      });
      const results = await Promise.allSettled(objects.map((o) => this.request('post', `${ collectionPath(o.api, o.object.metadata.namespace) }?dryRun=All`, o.object)));
      const errors = [];

      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          errors.push(this.t('elemental3.save.denied', { ...this.describe(objects[i]), error: errorText(r.reason) }, true));
        }
      });

      return errors;
    },

    async rollback(created) {
      const errors = [];

      for (const o of [...created].reverse()) {
        try {
          await this.request('delete', `${ collectionPath(o.api, o.object.metadata.namespace) }/${ o.object.metadata.name }`);
        } catch (e) {
          errors.push(this.t('elemental3.save.rollbackFailed', { ...this.describe(o), error: errorText(e) }, true));
        }
      }

      return errors;
    },

    async save(btnCb) {
      this.errors = [];

      if (this.validationErrors.length) {
        this.errors = this.validationErrors;
        btnCb(false);

        return;
      }

      const denied = await this.dryRun();

      if (denied.length) {
        this.errors = denied;
        btnCb(false);

        return;
      }

      // The identity CAPHV uses on Harvester: a kubeconfig of the logged-in user for the Harvester cluster,
      // the same call Rancher's Harvester cloud credential makes
      let kubeconfig;
      let identity;

      try {
        const cluster = this.mgmtClusters.find((c) => c.id === this.harvesterClusterId);

        // What Rancher says about it (its name, when it expires) is written on the HarvesterCluster: names and a time
        identity = await makeIdentity(cluster, (url, data) => this.send('post', url, data));
        kubeconfig = identity.kubeconfig;
      } catch (e) {
        this.errors = [this.t('elemental3.save.kubeconfig', { error: errorText(e) }, true)];
        btnCb(false);

        return;
      }

      // The credential of the Harvester cloud provider and CSI driver, when they were asked for: Harvester makes a
      // service account for the cluster in the VM namespace and answers with its kubeconfig (the call Rancher's own
      // cluster form makes). It is asked for before anything is created: without it the option cannot be kept.
      let cloudConfig = '';

      if (needsCloudConfig(this.effective, this.template)) {
        try {
          const req = cloudConfigRequest(this.harvesterClusterId, this.form.name, this.effective.vmNamespace);

          cloudConfig = cloudConfigText(await this.send('post', req.url, req.data));
          if (!/^\s*apiVersion:/m.test(cloudConfig)) {
            throw new Error('Harvester did not answer with a kubeconfig');
          }
        } catch (e) {
          this.errors = [this.t('elemental3.save.cloudConfig', { error: errorText(e), namespace: this.form.vmNamespace }, true)];
          btnCb(false);

          return;
        }
      }

      const created = [];
      let objects = this.build({
        kubeconfig, cloudConfig, identity
      });
      let current = objects[0];

      try {
        // The Cluster first: its UID makes the identity Secret an owned object
        const cluster = await this.request('post', collectionPath(API.cluster, this.form.namespace), current.object);

        created.push(current);
        objects = this.build({
          kubeconfig, cloudConfig, identity, clusterUid: cluster?.metadata?.uid
        });

        for (const o of objects.slice(1)) {
          current = o;
          await this.request('post', collectionPath(o.api, o.object.metadata.namespace), o.object);
          created.push(o);
        }
      } catch (e) {
        const errors = [this.t('elemental3.save.failed', { ...this.describe(current), error: errorText(e) }, true)];
        const rollbackErrors = await this.rollback(created);

        if (created.length && !rollbackErrors.length) {
          errors.push(this.t('elemental3.save.rolledBack'));
        }
        this.errors = [...errors, ...rollbackErrors];
        btnCb(false);

        return;
      }

      btnCb(true);
      // To the cluster's own page: it shows what is happening from the first second on. Rancher's
      // cluster list shows the cluster only after Rancher Turtles has imported it.
      this.$router.push(this.detailRoute);
    },

    sizeEdited(pool) {
      if (pool === 'workers' && this.form.workers.count > 0) {
        this.workerSizesEdited = true;
      }
    },

    cancel() {
      this.$router.push(this.doneRoute);
    },
  },
};
</script>

<template>
  <Loading v-if="$fetchState.pending" />
  <CruResource
    v-else
    :resource="value"
    :mode="mode"
    :can-yaml="false"
    :done-route="doneRoute"
    :errors="errors"
    :validation-passed="canCreate"
    :cancel-event="true"
    component-testid="elemental3-create"
    @error="e=>errors=e"
    @finish="save"
    @cancel="cancel"
  >
    <div data-testid="elemental3-form">
      <Banner
        v-if="missingPrerequisites.length"
        color="warning"
        data-testid="elemental3-prerequisites"
      >
        <div>
          <p>{{ t('elemental3.prerequisites.title') }}</p>
          <ul class="mb-0">
            <li
              v-for="(m, i) in missingPrerequisites"
              :key="i"
            >
              {{ m }}
            </li>
          </ul>
        </div>
      </Banner>
      <Banner
        v-if="!harvesterClusterOptions.length"
        color="error"
        data-testid="elemental3-no-harvester"
        :label="t('elemental3.prerequisites.noHarvester')"
      />
      <Banner
        v-if="harvesterError"
        color="error"
        data-testid="elemental3-harvester-error"
        :label="harvesterError"
      />
      <Banner
        v-if="!operatorInstalled"
        color="info"
        data-testid="elemental3-no-operator"
        :label="t('elemental3.prerequisites.noOperator')"
      />

      <h3>{{ t('elemental3.sections.cluster') }}</h3>
      <div class="row mb-20">
        <div class="col span-4">
          <LabeledSelect
            v-model:value="harvesterClusterId"
            :mode="mode"
            :options="harvesterClusterOptions"
            :required="true"
            :label="t('elemental3.fields.harvesterCluster')"
            data-testid="elemental3-harvester-cluster"
          />
        </div>
        <div class="col span-4">
          <LabeledInput
            v-model:value="form.name"
            :mode="mode"
            :required="true"
            :label="t('elemental3.fields.name')"
            data-testid="elemental3-name"
          />
        </div>
        <div class="col span-4">
          <LabeledSelect
            v-model:value="form.namespace"
            :mode="mode"
            :options="namespaceOptions"
            :required="true"
            :label="t('elemental3.fields.namespace')"
            :tooltip="t('elemental3.fields.namespaceTooltip')"
            data-testid="elemental3-namespace"
          />
        </div>
      </div>

      <div
        v-if="templates.length"
        class="row mb-10"
        data-testid="elemental3-template-row"
      >
        <div class="col span-8">
          <LabeledSelect
            v-model:value="templateKey"
            :mode="mode"
            :options="templateOptions"
            :label="t('elemental3.template.label')"
            :tooltip="t('elemental3.template.tooltip')"
            data-testid="elemental3-template"
          />
        </div>
      </div>
      <Banner
        v-if="template && templateProblems.length"
        color="error"
        data-testid="elemental3-template-unusable"
      >
        <div>
          <p
            v-for="(m, i) in templateProblems"
            :key="i"
            class="mb-0"
          >
            {{ m }}
          </p>
        </div>
      </Banner>
      <p
        v-if="template && !templateProblems.length"
        class="text-muted mb-20"
        data-testid="elemental3-template-note"
      >
        {{ t('elemental3.template.note') }}
        <span v-if="templateFixes.length">{{ t('elemental3.template.fixes', { fields: templateFixes.join(', ') }, true) }}</span>
      </p>

      <h3 v-if="!(fixed('image') && fixed('kubernetesVersion'))">
        {{ t('elemental3.sections.release') }}
      </h3>
      <div
        v-if="!fixed('image')"
        class="row mb-10"
      >
        <div class="col span-8">
          <LabeledSelect
            v-model:value="releaseKey"
            :mode="mode"
            :options="releaseOptions"
            :loading="harvester.loading"
            :required="true"
            :label="t('elemental3.fields.release')"
            :placeholder="t('elemental3.fields.releasePlaceholder')"
            data-testid="elemental3-release"
          />
        </div>
        <div
          v-if="needsKubernetesVersion"
          class="col span-4"
        >
          <LabeledInput
            v-model:value="form.kubernetesVersion"
            :mode="mode"
            :required="true"
            :label="t('elemental3.fields.kubernetesVersion')"
            :tooltip="t('elemental3.fields.kubernetesVersionTooltip')"
            placeholder="v1.37.2+rke2r1"
            data-testid="elemental3-kubernetes-version"
          />
        </div>
      </div>
      <Banner
        v-if="needsKubernetesVersion && !release.releaseManifest"
        color="warning"
        data-testid="elemental3-unverified-image"
        :label="t('elemental3.release.unverifiedImage')"
      />
      <Banner
        v-if="needsKubernetesVersion && release.releaseManifest"
        color="info"
        data-testid="elemental3-release-without-version"
        :label="t('elemental3.release.releaseWithoutVersion', { release: release.releaseManifest }, true)"
      />
      <p class="text-muted mb-20">
        {{ t('elemental3.arch') }}
      </p>

      <h3>{{ t('elemental3.sections.harvester') }}</h3>
      <div class="row mb-20">
        <div
          v-if="!fixed('vmNamespace')"
          class="col span-3"
        >
          <LabeledSelect
            v-model:value="form.vmNamespace"
            :mode="mode"
            :options="vmNamespaceOptions"
            :loading="harvester.loading"
            :required="true"
            :label="t('elemental3.fields.vmNamespace')"
            data-testid="elemental3-vm-namespace"
          />
        </div>
        <div
          v-if="!fixed('network')"
          class="col span-3"
        >
          <LabeledSelect
            v-model:value="form.network"
            :mode="mode"
            :options="networkOptionsList"
            :loading="harvester.loading"
            :required="true"
            :label="t('elemental3.fields.network')"
            data-testid="elemental3-network"
          />
        </div>
        <div
          v-if="!fixed('sshKeyPair')"
          class="col span-3"
        >
          <LabeledSelect
            v-model:value="form.sshKeyPair"
            :mode="mode"
            :options="keyPairOptionsList"
            :loading="harvester.loading"
            :required="true"
            :label="t('elemental3.fields.sshKeyPair')"
            :tooltip="t('elemental3.fields.sshKeyPairTooltip')"
            data-testid="elemental3-ssh-key-pair"
          />
        </div>
      </div>

      <p
        v-if="!fixedAddress && !fixed('endpointMode')"
        class="text-muted mb-10"
        data-testid="elemental3-endpoint-load-balancer"
      >
        {{ t('elemental3.endpoint.loadBalancer') }}
      </p>
      <Banner
        v-if="lbRight === 'denied' && !fixedAddress && !fixed('endpointMode')"
        color="warning"
        data-testid="elemental3-endpoint-denied"
        :label="t('elemental3.endpoint.denied', { namespace: form.vmNamespace })"
      />
      <div
        v-if="!fixed('endpointMode')"
        class="row mb-20"
      >
        <div class="col span-6">
          <Checkbox
            v-model:value="fixedAddress"
            :mode="mode"
            :label="t('elemental3.endpoint.fixedAddress')"
            :tooltip="t('elemental3.endpoint.fixedAddressTooltip')"
            data-testid="elemental3-fixed-address"
          />
        </div>
        <div
          v-if="fixedAddress"
          class="col span-3"
        >
          <LabeledInput
            v-model:value="form.controlPlaneHost"
            :mode="mode"
            :required="true"
            :label="t('elemental3.fields.controlPlaneHost')"
            :tooltip="t('elemental3.fields.controlPlaneHostTooltip')"
            data-testid="elemental3-control-plane-host"
          />
        </div>
      </div>

      <div
        v-for="pool in ['controlPlane', 'workers']"
        :key="pool"
        :data-testid="`elemental3-pool-${ pool }`"
      >
        <h3>{{ t(`elemental3.sections.${ pool }`) }}</h3>
        <div class="row mb-20">
          <div class="col span-3">
            <LabeledInput
              v-model:value.number="form[pool].count"
              type="number"
              :min="pool === 'controlPlane' ? 1 : 0"
              :mode="mode"
              :required="true"
              :label="t('elemental3.fields.count')"
              :data-testid="`elemental3-${ pool }-count`"
            />
          </div>
          <div
            v-if="!fixed(`${ pool }.cpu`)"
            class="col span-3"
          >
            <UnitInput
              v-model:value="form[pool].cpu"
              suffix="C"
              min="1"
              :mode="mode"
              :required="true"
              :label="t('elemental3.fields.cpu')"
              :data-testid="`elemental3-${ pool }-cpu`"
              @update:value="sizeEdited(pool)"
            />
          </div>
          <div
            v-if="!fixed(`${ pool }.memory`)"
            class="col span-3"
          >
            <UnitInput
              v-model:value="form[pool].memory"
              suffix="GiB"
              min="1"
              :mode="mode"
              :required="true"
              :label="t('elemental3.fields.memory')"
              :data-testid="`elemental3-${ pool }-memory`"
              @update:value="sizeEdited(pool)"
            />
          </div>
          <div
            v-if="!fixed(`${ pool }.disk`)"
            class="col span-3"
          >
            <UnitInput
              v-model:value="form[pool].disk"
              suffix="GiB"
              min="1"
              :mode="mode"
              :required="true"
              :label="t('elemental3.fields.disk')"
              :data-testid="`elemental3-${ pool }-disk`"
              @update:value="sizeEdited(pool)"
            />
          </div>
        </div>
        <div
          v-if="pool === 'workers'"
          class="row mb-20"
        >
          <div class="col span-6">
            <Checkbox
              v-model:value="form.autoReplace"
              :mode="mode"
              :label="t('elemental3.autoReplace.wizard')"
              :tooltip="t('elemental3.autoReplace.wizardTooltip')"
              data-testid="elemental3-auto-replace"
            />
          </div>
        </div>
      </div>

      <h3
        v-if="!(fixed('cloudProvider') && fixed('registry'))"
        class="mt-20"
      >
        {{ t('elemental3.sections.services') }}
      </h3>
      <div
        v-if="!fixed('cloudProvider')"
        class="row mb-10"
      >
        <div class="col span-8">
          <Checkbox
            :value="form.cloudProvider === 'harvester'"
            :mode="mode"
            :label="t('elemental3.cloudProvider.label')"
            :tooltip="t('elemental3.cloudProvider.tooltip')"
            data-testid="elemental3-cloud-provider"
            @update:value="form.cloudProvider = $event ? 'harvester' : 'none'"
          />
        </div>
      </div>
      <div
        v-if="!fixed('registry')"
        class="row mb-10"
      >
        <div class="col span-5">
          <LabeledInput
            v-model:value="form.registry.endpoint"
            :mode="mode"
            :label="t('elemental3.registry.endpoint')"
            :tooltip="t('elemental3.registry.endpointTooltip')"
            placeholder="registry.example.com:5000"
            data-testid="elemental3-registry-endpoint"
          />
        </div>
        <div
          v-if="form.registry.endpoint"
          class="col span-3"
        >
          <LabeledInput
            v-model:value="form.registry.username"
            :mode="mode"
            :label="t('elemental3.registry.username')"
            data-testid="elemental3-registry-username"
          />
        </div>
        <div
          v-if="form.registry.endpoint"
          class="col span-3"
        >
          <LabeledInput
            v-model:value="form.registry.password"
            :mode="mode"
            type="password"
            :label="t('elemental3.registry.password')"
            data-testid="elemental3-registry-password"
          />
        </div>
      </div>
      <div
        v-if="form.registry.endpoint && !fixed('registry')"
        class="row mb-20"
      >
        <div class="col span-8">
          <Checkbox
            v-model:value="form.registry.insecure"
            :mode="mode"
            :label="t('elemental3.registry.insecure')"
            data-testid="elemental3-registry-insecure"
          />
          <LabeledInput
            v-model:value="form.registry.keep"
            :mode="mode"
            class="mt-10"
            :label="t('elemental3.registry.keep')"
            :tooltip="t('elemental3.registry.keepTooltip')"
            placeholder="http://192.168.0.10:5000"
            data-testid="elemental3-registry-keep"
          />
          <p class="text-muted e3-small">
            {{ t('elemental3.registry.note') }}
          </p>
        </div>
      </div>
    </div>
  </CruResource>
</template>
