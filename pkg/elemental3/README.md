# Elemental 3 cluster provisioning (experimental)

Adds an **Elemental 3** card to Cluster Management > Create in Rancher (>= 2.15). The card opens a form that
creates an RKE2 cluster of Elemental 3 nodes on Harvester VMs through Cluster API. x86-64 only.

The form only writes objects, with the rights of the logged-in user, that can equally be applied with `kubectl`:

| Object | Name |
|---|---|
| `Cluster` (cluster.x-k8s.io/v1beta2), labelled `cluster-api.cattle.io/rancher-auto-import: "true"` | `<name>` |
| `Secret` with the Harvester kubeconfig CAPHV uses, owned by the Cluster | `<name>-harvester-identity` |
| `HarvesterCluster` (infrastructure.cluster.x-k8s.io/v1beta1) | `<name>` |
| `RKE2ControlPlane` (controlplane.cluster.x-k8s.io/v1beta2) | `<name>-cp` |
| `HarvesterMachineTemplate` x 2 | `<name>-cp`, `<name>-worker` |
| `RKE2ConfigTemplate` (bootstrap.cluster.x-k8s.io/v1beta2) | `<name>-worker` |
| `MachineDeployment` | `<name>-md-0` |
| `MachineHealthCheck` for the worker pool, unless switched off in the form | `<name>-md-0-auto-replace` |

Everything after that is done by controllers on the management cluster: Cluster API and Rancher Turtles, the RKE2
provider (CAPRKE2) and the Harvester provider (CAPHV). The extension contains no lifecycle logic.

Needs on the management cluster: Rancher Turtles with Cluster API, CAPRKE2, CAPHV, and create rights on the kinds
above in the chosen namespace. Optional: the Elemental image build operator (`NodeImage`), which lets the user pick
a release instead of a Harvester image plus its Kubernetes version. Needs in Harvester: an Elemental 3 generic node
image, a VM network, an SSH key pair, and for the user the right to create and delete load balancers
(`loadbalancers.loadbalancer.harvesterhci.io`) in the VM namespace.

Control plane address: by default the Harvester provider creates a Harvester load balancer (address by DHCP) and the
form asks for no address (`loadBalancerConfig.ipamType: dhcp` with a listener for RKE2's port 9345, no
`controlPlaneEndpoint`). "Advanced: use a fixed control plane address" writes `ipamType: external`, the typed
endpoint and a kube-vip manifest instead. Both need a Harvester provider that creates the load balancer with a
namespace-scoped identity, publishes node addresses and knows `external` (CAPHV v0.10.1 does not; the fork's
`v0.10.1-e3p1` build does). The form writes no node address script and depends on no helper script.

## The cluster page (since 0.2.0; this section describes 0.4.0)

Cluster Management > Elemental 3 Clusters lists the clusters; a cluster's page shows provisioning progress, the
Elemental release with the upgrade, machine pools, machines, conditions and events. The page reads object status with
the rights of the logged-in user and writes only on a click: the replica count of a pool, the deletion of a worker
`Machine` (Replace), a new `HarvesterMachineTemplate` plus the pool's reference to it (Change size), the cluster's one
`Release` (lifecycle.suse.com/v1alpha1, in the workload cluster, through Rancher's cluster proxy), and the deletion
of the `Cluster`. While an upgrade runs the state reads "Upgrading"; while a control plane node restarts and
Rancher cannot reach the cluster, the page says so and keeps showing the last progress it read.

**Versions shown.** Cluster API keeps the Kubernetes version a cluster was created with; an upgrade in place by the
Lifecycle Manager changes the nodes, not `spec.version`. The header and the pool table therefore show the kubelet
versions of the nodes (from the workload cluster, else from `Machine.status.nodeInfo`) and say when Cluster API
declares another one. "Current release" is `Release.status.version`, else the release the cluster was created from.

**Releases offered for an upgrade.** The picker reads the release catalog of the management cluster first:
`AvailableRelease` objects (`lifecycle.suse.com/v1alpha1`, cluster-scoped, written by the catalog controller of the
Lifecycle Manager from the OCI repositories named by `ReleaseSource` objects). Each entry shows the version, the
Kubernetes and operating system versions its manifest states, and "last known, source not reachable" when the
catalog marks it stale. Offered: a higher version of the same lineage (the name the manifest states; the lineage of
the current release is looked up in the catalog, and where the catalog does not hold it the manifest repository
name is compared instead). What is not offered is listed with a one-line reason. Needs `list` on
`availablereleases.lifecycle.suse.com`. Where the catalog is not installed (HTTP 404), not readable (403) or empty,
the picker lists what it listed before the catalog existed, and says so in one line: `NodeImage` objects of the
image build operator, Harvester images that carry the annotation `elemental.suse.com/release-manifest`, and the
releases other clusters in the namespace were created from. A version, or a whole manifest reference
`registry/path/manifest:version`, can always be typed. The rules are in `lib/catalog.ts` and `lib/release.ts`
(`offeredReleases`).

Since 0.5.1: an entry reads `version · [last known ·] Kubernetes …, OS … [· source <name>]`
(the catalog source is named when the release comes from another repository than the current one; the repository
itself is shown under the picker for the selected release, with a warning when that entry is stale). Nothing is
selected by default; the list is ordered highest first, so the first entry is the newest release the cluster can
reach. The catalog is read again once a minute. "Higher" is decided exactly as the Lifecycle Manager's admission
webhook decides it (`compareVersions` in `lib/release.ts`, a port of `version.Parse(new).Compare(applied)` of
`k8s.io/apimachinery/pkg/util/version`), which is not semantic version precedence: a numeric field against a
non-numeric one is compared as text, so `1.37.2-26.4` is higher than `1.37.2-26.3-e3p.1` and `1.37.2-26.10` is
lower, and the order is not transitive. `lib/__tests__/webhook-order.json` is a table printed by the webhook's own
function; the unit tests replay all of it.

**Ready for an upgrade.** Rancher changes an imported cluster for some minutes after it reports it ready: it replaces
the system upgrade controller the release installed with the chart of its setting
`system-upgrade-controller-chart-version`, and installs its node agent with a Plan. An upgrade started before that
fails in cordon and drain until Rancher is done. The release panel reads, with the rights of the cluster's owner:

| Check | Read | Passes when |
|---|---|---|
| Lifecycle Manager | the `Release` API of the workload cluster | it answers (the release installs its Lifecycle Manager a few minutes after the first boot) |
| chart | Rancher setting `system-upgrade-controller-chart-version` (management cluster); `apps.catalog.cattle.io` `cattle-system/system-upgrade-controller` (workload cluster) | the Helm release has the setting's chart version, is `deployed` and carries Rancher's label `catalog.cattle.io/cluster-repo-name` |
| controller | `Deployment` `cattle-system/system-upgrade-controller` | generation observed, every replica updated and available |
| plans | `plans.upgrade.cattle.io` in `cattle-system`, and the nodes | no Plan has nodes in `status.applying`, none has `Complete` other than `True`, and every node a Plan selects carries `plan.upgrade.cattle.io/<plan>` with the Plan's `latestHash` |

One check failing: "not ready yet", and Upgrade stays disabled. Something unreadable, or the right chart version
without Rancher's label: a warning, Upgrade stays possible. The rule is in `lib/release.ts` (`upgradeReadiness`).

## Manage controls on the cluster page (since 0.6.0)

All of them write objects a user could apply with `kubectl`, with the rights of the logged-in user; the rules are
in `lib/manage.ts`. x86-64 only, tried on Harvester VMs only.

| Control | Where | What is written |
|---|---|---|
| **Automatic replacement** of a failed worker machine | Create form: on by default (one box). Cluster page, under the pool table: on with a number of minutes, or off | One `MachineHealthCheck` `<pool>-auto-replace` for the worker pool: node `Ready` false or unknown for the minutes (default 5), 30 minutes for a new machine to become a node, no limit on unhealthy machines. Off deletes it. Control plane machines are not selected |
| **Node labels** of a worker pool | Under the pool table: Edit labels | One new `RKE2ConfigTemplate` (the pool's with `agentConfig.nodeLabels` replaced) and the pool's `bootstrap.configRef.name`. Cluster API replaces the pool's machines one by one. Keys under `kubernetes.io` and `k8s.io` are refused in the form |
| **Rotate certificates** | Header | Workers: `spec.rollout.after` on the MachineDeployment. Control plane: the node annotation `elemental.suse.com/certificates-rotated` in `agentConfig.nodeAnnotations` of the RKE2ControlPlane (it has no `rolloutAfter`; a changed bootstrap configuration is what makes the RKE2 provider replace its machines). Every replaced node gets new certificates from the cluster's authorities when it joins; the authorities stay. The form estimates when the oldest certificates run out (the day the oldest node joined plus 365 days; the certificates themselves cannot be read through an API). The page counts replaced machines. Not offered while an upgrade runs, and not on a cluster that was upgraded in place (the machine templates still name the image it was created from) |
| **Download kubeconfig**, **Members**, **Projects** | Header, once Rancher has imported the cluster | Nothing by this extension: Rancher's own kubeconfig for the imported cluster and Rancher's own pages for cluster members and for projects and namespaces |
| **Snapshots** tab: list | Tab | Reads `etcdsnapshotfiles.k3s.cattle.io` in the workload cluster through Rancher's proxy |
| **Snapshots** tab: schedule, retention, S3 target | Change schedule | `serverConfig.etcd.backupConfig` of the RKE2ControlPlane (`scheduleCron`, `retention`, `s3`), and for S3 one Secret with the two keys, owned by the Cluster. The RKE2 provider replaces the control plane machines to apply it |
| **Snapshots** tab: Snapshot now | Button | One `Job` in `kube-system` of the workload cluster: a privileged pod on a control plane node that enters the host's namespaces and runs the node's own `rke2 etcd-snapshot save --name on-demand`. This is the one place where the page starts work on a node itself: Cluster API and the RKE2 provider have no object for a snapshot on request. The Job removes itself an hour after it finished |

Snapshots that exist only as files on control plane nodes are deleted when those machines are replaced (a schedule
change, a certificate rotation): seen in the lab, and the two forms say how many would be lost (since 0.6.2).

Not built: certificate expiry dates read from the certificates, rotation in place, labels and size of the control plane
pool, chart values.

## Layout

- `provisioner.ts`: the card (`IClusterProvisioner` with its own `component`)
- `components/CreateCluster.vue`: the form
- `pages/ClusterList.vue`, `pages/ClusterDetail.vue`: the list and the cluster page
- `lib/objects.ts`: form values to objects, validation, the machine size change (no dependencies)
- `lib/harvester.ts`: Harvester and `NodeImage` data to form choices (no dependencies)
- `lib/status.ts`: object status to progress phases, problems, pool and machine rows (no dependencies)
- `lib/release.ts`: the release, upgrade phases, pre-flight, readiness, running versions (no dependencies)
- `lib/catalog.ts`: the release catalog and the fallback when there is none (no dependencies)
- `lib/manage.ts`: automatic replacement, node labels, certificate rotation, snapshots (no dependencies)
- `lib/restore.ts`: the restore request, what is shown of its status, when it is offered (no dependencies)

## Build, lint, test

```sh
yarn install --frozen-lockfile
yarn build-pkg elemental3
yarn lint:elemental3
yarn test:elemental3
```

## Chart values, S3 CA certificate, deleting a snapshot (0.7.0)

**Chart values** (tab of the cluster page). Lists the charts of the release that are installed and upgraded by the
Lifecycle Manager (HelmChart objects in `kube-system` of the workload cluster that carry its label), with the user's
own values. "Edit values" takes YAML, checks that it is a mapping, shows the difference line by line, asks the API
server and the Lifecycle Manager's webhook with a dry run, and on "Apply" writes one merge patch of the cluster's
`Release`: `spec.componentConfiguration.helm` with the entry of that chart replaced. Nothing else is written. A
Lifecycle Manager that knows the reason `VersionApplied` (carried build 0.3.1-e3p.7 or later, release 1.37.2-30.1-e3p.10; the two builds before it do not report every refused value) then upgrades that chart
only; no node is visited. The tab shows the state of the change from the Release's conditions, with Helm's error when
the chart refuses the values, and the values can then be corrected. Not offered on a cluster without a Release (never
upgraded through the Lifecycle Manager): creating one would start an upgrade that visits every node.

**S3 endpoint with a private CA.** The S3 form takes a CA certificate (PEM). It is written to a Secret of its own
(key `ca.pem`, owned by the Cluster) and referenced as `backupConfig.s3.endpointCAsecret`; verification stays on.

**Deleting a snapshot taken with Snapshot now.** One Job in `kube-system` of the workload cluster that runs
`rke2 etcd-snapshot delete <name>` on the node that has the file; RKE2 removes the file and, with an S3 target, the
object. Scheduled snapshots are not offered for deletion: retention removes them.

## Restore from a snapshot (0.7.4)

**Restore** on a row of the Snapshots tab (a file on a control plane node, or an object in the S3 bucket). The page
writes ONE object on the management cluster, `EtcdRestore` (`etcdrestore.e3p.io/v1alpha1`) in the namespace of the
Cluster, with `clusterName`, `snapshotName` and `source` (`local` for a file row, `s3` for a bucket row). A restore
controller on the management cluster does the work (`jeffm-automata/cluster-api-provider-rke2`,
`exp/etcdrestore`); the extension contains no restore logic. Everything the page knows about the object is in
`lib/restore.ts`.

- **Confirmation**: says what is lost, that the API is away for minutes, what is restarted and what a failure costs;
  the name of the cluster has to be typed.
- **Progress**: phase, message and per-server results from the object's status, read from the management cluster,
  so it stays visible while the API of the cluster is away and after the page is loaded again. The end is the
  backend's `Succeeded` or `Failed` with its message. For a failure the page says what the backend says about the
  data: nothing was changed, the old data is back, or etcd was restored but not every node came back; when the
  backend says none of these, the page says that it did not say.
- **Offered only** with the control plane intact. Checked at every refresh: no other restore of the cluster runs;
  Rancher reaches the cluster; every control plane node is Ready; no upgrade and no change of chart values runs;
  no machine is being created, replaced or deleted; the Cluster is not paused; no snapshot Job of the page runs.
  Per row: the file's node is still part of the cluster, RKE2 reports the snapshot usable, and the snapshot is not
  older than the last upgrade (the restored data would name the release from before; not tested, so not offered.
  After a change of chart values that followed a second upgrade only the first upgrade is still known to the page).
- **Not shown**, with the reason in a banner, when the management cluster does not serve the API (no controller) or
  the account may not create the object in the namespace. When no control plane machine is healthy this restore
  cannot be used; the page then offers the rebuild below.
- A request that the controller does not answer within 90 seconds is reported as such and can be withdrawn (the
  object is deleted; nothing has been changed by it).
- While a restore runs the cluster's badge reads "Restoring", and Snapshot now, Delete, Change schedule, Upgrade and
  Rotate certificates are disabled.

## Rebuild after the loss of every control plane machine (0.7.5)

When Cluster API reports **no** control plane machine of an initialized cluster as healthy **and** Rancher does not
reach the API, the Snapshots tab offers **Rebuild from this snapshot** instead of Restore. It is not offered while
one control plane machine is healthy (`lostBlock` in `lib/restore.ts`). The page writes the same ONE `EtcdRestore`
object, with `source: s3` and `controlPlaneLost: true`; the restore controller and the carried control plane provider
(`jeffm-automata/cluster-api-provider-rke2`, `agent/RESTOREB-e3p`) delete the control plane machines from before,
create one machine that restores the snapshot from the bucket before RKE2 starts, and let the others join.

- **Where the list comes from.** The list of snapshots is read from the cluster itself, which is gone. While the
  cluster answers, the page therefore keeps a copy of the rows that are objects in the S3 bucket in an annotation of
  the Cluster object on the management cluster (`elemental.suse.com/s3-snapshots`: names, times, sizes, the release;
  at most 30 rows; written with the user's own right to patch the Cluster, only when the rows differ, never during
  a restore or an upgrade). No S3 credential reaches the browser and the bucket is never read by the page. This is
  the one write the page makes without a click.
- **What the copy cannot show.** Snapshots taken after the page last read the list (with a schedule: the newest
  ones, unless somebody had the page open), and whether an object it names is still in the bucket. A cluster nobody
  ever opened in this page with a right to patch the Cluster has no copy. For these cases a snapshot can be named by
  hand; the controller checks from the management cluster that the bucket holds it before anything is changed.
  A list published by the restore controller from the bucket itself would have none of these limits; it needs a
  change of the controller and is not built.
- **What the guard cannot tell.** Machines that are only restarting or cut off from the management cluster for
  longer than the provider's check (an upgrade of a single control plane node, a network fault) look the same from
  the management cluster. The confirmation says so; with the statement the provider deletes them.
- **Confirmation**: the statement that the control plane is lost, what is lost (everything after the snapshot; the
  machines Cluster API still lists, with their disks), what is rebuilt (new machines and node names; same cluster
  name, address and Rancher cluster; workers kept), lab timings as single samples, what a failure costs, and, for a
  cluster that was upgraded in place, that new machines start from the node image it was created with. The name of
  the cluster has to be typed.
- **Workers that are kept** (0.7.6, with the restore controller of RESTOREFIX) watch from a version of the cluster
  that is gone and would see no changes until the restored cluster has caught up. The controller writes to the
  restored cluster until its revision is past the one it last read from the cluster before the loss, restarts the
  API servers so that every client from before lists again, and restarts the RKE2 agent on the worker with a Job.
  After a restore in place it does the same with the revision the cluster had when it stopped. The writes are
  limited to 2 hours (lab: 85 to 99 writes a second). The confirmation and the progress texts say so; the page
  itself does nothing new.
- **Progress and end** as for a restore in place: phases `Validating`, `Rebuilding`, `Verifying`, the controller's
  message with the provider's phase, and for a failure whether nothing was changed (failed in the checks, or refused
  by the provider), the control plane was not rebuilt (it may have no machine left), or it was rebuilt but not every
  node came back.
- While no control plane machine is healthy and Rancher does not reach the API, the badge reads "Control plane
  unreachable" and the Provisioning panel and the release say what is true (nothing is provisioned; the release is
  recorded in the cluster and cannot be read). During any restore the Provisioning panel names the restore.

## Upgrade checks and progress (0.7.7)

- **A withdrawn release is refused**, also when its reference is typed by hand. The check "not withdrawn" in the
  list of checks before the upgrade fails with the reason from the release catalog (annotation
  `lifecycle.suse.com/withdrawn` on the `AvailableRelease`), and "Upgrade" stays disabled. Before 0.7.7 a typed
  withdrawn release was only warned about. A target the catalog does not list cannot be judged by the page; the
  Lifecycle Manager refuses a release that is withdrawn in its registry (0.3.1-e3p.8 and later), and the page shows
  that answer in the line of the server-side dry run.
- **The Lifecycle Manager's own checks** (`Release` `status.preflight`, condition `PreflightPassed`; 0.3.1-e3p.8 and
  later) are shown under the release: upgrade path, registry, disk space on the nodes, each with its state and the
  Lifecycle Manager's sentence. While a check fails the page says that the upgrade has not started, that nothing was
  changed, and that it starts by itself when the checks pass.
- **Progress**: the percent and "n of m nodes upgraded" of `Release` `status.progress`, with the nodes an upgrade
  job is running on. The page computes no number of its own: it shows what the API states
  (`data-testid="elemental3-upgrade-percent"`, attributes `data-percent`, `data-nodes-upgraded`, `data-nodes-total`,
  `data-phase`). With an older Lifecycle Manager neither block is shown.

## Rollout options, a failed upgrade, replacing a control plane machine (0.7.8)

- **Upgrade options** (under the release picker): worker nodes at the same time, control plane nodes at the same
  time, drain on or off, drain timeout. They are written into the `Release` (`workerConcurrency`,
  `controlPlaneConcurrency`, `disableDrain`, `drainTimeout`), only where they differ from the defaults, so a
  `Release` with untouched options is the two-field object it always was. The page refuses what the Lifecycle
  Manager refuses (a control plane concurrency that costs etcd its quorum, a timeout outside 1 to 360 minutes)
  before anything is sent, and the server-side dry run is repeated when an option changes. Control plane
  concurrency and the drain timeout need Lifecycle Manager 0.3.1-e3p.9 in the target release.
- **A failed upgrade** is shown with the phase, the nodes (`status.progress.failedNodes`) and the Lifecycle
  Manager's reason, and with what happens next: it retries a failed node three times by itself ("nothing needs
  to be done"), and when it gave up the page offers **Retry**, which writes the annotation
  `lifecycle.suse.com/retry-requested` on the `Release` and nothing else.
- **Replace for a control plane machine**: the same one action as for a worker (confirm, then one DELETE of the
  Machine), offered only while etcd would keep its quorum: three or more control plane machines, every other
  one Running with a healthy node, no rollout of the control plane, no upgrade or restore running. Otherwise the
  button is disabled and its title says why.

## What the lab found with 0.7.7, and node images after an upgrade (0.7.9)

- **A webhook's refusal is not a missing right.** An admission webhook answers HTTP 403 like a missing right
  does. The page now tells them apart by the text and shows the Lifecycle Manager's reason alone, without
  "Missing right: create releases.lifecycle.suse.com".
- **A typed bare version on a cluster with no `Release`** takes the repository of the catalog entry with that
  version (or the one repository all known releases share), so the "not withdrawn" check is reached. Where the
  repository cannot be decided the page still asks for the whole reference.
- **Record the installed release.** A cluster created from a node image has no `Release`. When the page knows what
  the cluster was created from, one button writes the `Release` of that version. Lifecycle Manager 0.3.1-e3p.10
  asks the nodes what they run and visits none; an older one cordons each node once.
- **Node image after an upgrade** (`lib/nodeimage.ts`). When the `Release` is applied and this Harvester has an
  imported image annotated `elemental.suse.com/release-manifest: <repository>:<version>` for it, the page offers
  "Start new worker machines at <release>": one JSON patch of the image name inside the existing worker
  HarvesterMachineTemplate, with a test of the value read. No machine is replaced. The control plane template is
  not edited (`CONTROL_PLANE_TEMPLATE_EDIT = false`) until the lab has tried it. Without such an image the page
  says that new machines are upgraded after they join.

## A check without a verdict, machines that catch up (0.7.10)

- A pre-flight check of the Lifecycle Manager can be **Pending** (0.3.1-e3p.11: the free disk space of a node is
  read twice and both readings must agree). The page shows "has not started yet, nothing has failed" instead of
  the blocked banner.
- **`status.catchUp`**: machines that joined after the release was applied and are being brought to it are shown
  under the release as such; the release stays "applied" at 100%.

## After the second full lab run (0.7.11)

- **Give up an upgrade that has not started.** While the Lifecycle Manager's checks hold an upgrade (failed, or no
  verdict yet), "Give up the upgrade to X" sets the applied release again, or deletes the Release when it is the
  cluster's first. Needs Lifecycle Manager 0.3.1-e3p.13; an older one refuses and the page shows its reason.
- **Catch-up is not "Rancher is still setting up".** While machines that joined later are brought to the applied
  release, the readiness box says so.
- **Options of the last upgrade follow the cluster.** "2 workers at the same time" from the last upgrade is lowered
  when the pool has shrunk, with a line that says so, instead of keeping Upgrade disabled.
- **Attempts that ended without success** (`status.failedAttempts`) are listed under the release: node, time,
  container, exit code and reason.

## Node images that name their release (0.7.12)

A Harvester image with the annotation `elemental.suse.com/release-manifest: <repository>:<version>` is offered in the
create form as that release, and the release is written on the Cluster as what it was created from (so the cluster
page can offer "Record ... as installed"). The Kubernetes version comes from
`elemental.suse.com/kubernetes-version` when the image has it; otherwise from the release catalog on the management
cluster; when neither says it, only the version is asked for. Before 0.7.12 an image with the release annotation
alone was treated as unverified and no origin was recorded.

## Deploy extras (0.7.13)

- **Load balancers and volumes from Harvester** (create form, off by default): RKE2 is told that its cloud provider is
  Harvester and installs the Harvester cloud provider and CSI driver it ships. The form asks Harvester for the
  credential as the logged-in user (`POST /k8s/clusters/<harvester>/v1/harvester/kubeconfig`: a service account
  named after the cluster in the VM namespace), keeps it in a Secret owned by the Cluster, and every machine gets it
  as a file through its bootstrap data.
- **Registry mirror** (create form): every node pulls all images through it (`privateRegistriesConfig`, mirror `*`);
  user name and password are kept in a Secret owned by the Cluster.
- **Credential of the Harvester provider** (cluster page): when its Rancher token expires, a warning 14 days before,
  and "Renew the credential" (a new kubeconfig of the logged-in user replaces the one in the identity Secret).

## After the first run of the deploy extras (0.7.14)

- **SELinux.** The Harvester cloud provider gets its credential from a Secret of the new cluster (chart value
  `cloudConfig.secretName`) instead of the host file an ordinary container may not read; the CSI controllers run with
  `podSecurityContext.seLinuxOptions.type: spc_t`, the value the chart documents for guest clusters with SELinux
  enforcing. The host file stays for the CSI node pods, which are privileged.
- **Registry mirror.** The form writes the whole `registries.yaml` itself (a Secret of the cluster) to
  `/var/lib/elemental/kubernetes/registries.yaml`, from where an Elemental node image installs it, and to
  `/etc/rancher/rke2/registries.yaml`. The bootstrap provider's `privateRegistriesConfig` is not used: the node image
  overwrote what it wrote. "Registries to keep reaching directly" names registries of the node image's own file that
  must survive.
- **Credential.** A tenant may create and delete Secrets on the management cluster but not read or patch them. The
  token's name is written on the HarvesterCluster (`elemental.suse.com/identity-token`) and its expiry is read from
  Rancher; "Renew the credential" deletes the identity Secret and creates it again.

## Requests never end the session; the delete in the open (0.7.15)

- **Every request of the extension is sent with `redirectUnauthorized: false`** (`lib/request.ts`). Rancher's store
  answers any 401 by logging the user out, and a logout deletes the token the session runs on. The extension asks
  other clusters through Rancher (a workload cluster that is being created or deleted, Harvester); a 401 from one of
  them is an error of that request, not the end of the user's session.
- **What Delete writes** is one function, `deleteCalls`: the cluster's LoadBalancer Services first (with Harvester as
  cloud provider, so that the cloud provider removes their load balancers while it still runs), the Cluster, and the
  cloud provider's service account on Harvester. It never touches a Rancher token, a kubeconfig object or a Secret,
  whatever the cluster's annotations say, and refuses to build a call that would.
- **The identity is made as a Rancher Kubeconfig object** (what "Download KubeConfig" does). Its name and its expiry
  are written on the HarvesterCluster (`elemental.suse.com/identity-kubeconfig`, `identity-expires`), so the page shows
  the expiry without asking Rancher. The token's name is recorded in both spellings (`name` and `ext/name`): 0.7.14 did
  not know the second and wrote no annotation for a cluster made by the form.

## Create from a template: clusters made from a ClusterClass (0.7.16)

Unit-tested and built; **not run against a management cluster**: no ClusterClass is installed in the lab yet.

**The switch.** The create form shows a "Template" choice only when it can list at least one ClusterClass that carries
the label `elemental.suse.com/cluster-class: harvester`, in the namespace `e3p-templates` (published by an administrator)
or in the namespace the cluster is created in. No class, or no right to list classes: the form is exactly what it was.
The choice starts at "None (write the objects one by one)". `CLASS_CREATE` in `lib/topology.ts` turns the feature off
in the code.

**Create.** With a template the form writes ONE Cluster API object, a `Cluster` whose `spec.topology` names the class,
and the Secrets it needs (identity always; the cloud provider's credential and the registry file when asked for), where
it writes eight to eleven objects otherwise. The class is `clusterclass/elemental3-harvester.yaml` of the project. That
the result is the same cluster is checked outside this repository: the unit test `topology-cases` writes the Clusters,
the project's offline check runs them through Cluster API's own topology code and compares what comes out with
`buildObjects` (0 differences).

**A template pins values.** A template is a copy of the class that fixes some values: a variable that allows one value
only (`enum` with one entry), or a variable that is gone. The form does not ask for what the template decides and says
what that is. A template that fixes the node image must name the Kubernetes version the image contains (annotation
`elemental.suse.com/kubernetes-version` on the class, or `spec.kubernetesVersions` with one entry). A template that pins
the cloud provider to `harvester` must do it by value, not by removing the variable: the form has to know that it must
make the credential. A class that requires a variable this form does not know cannot be used from the form.

**The cluster page on such a cluster.** Cluster API's topology controller owns every object but the Cluster and puts
a direct change back. So every write of the page is one JSON patch of the Cluster that replaces `spec.topology` after
a test of the `resourceVersion` that was read:

| Action | On a cluster made from a template |
|---|---|
| Scale a pool or the control plane | `replicas` in the topology |
| Machine size of a pool | the pool's own value of the variable `workerMachine` |
| Automatic replacement on/off, minutes | `healthCheck` of the pool (the MachineHealthCheck is the controller's) |
| Node labels of a pool | the pool's own value of the variable `workerLabels` |
| Rotate certificates | variable `certificateRotation` (control plane), `rollout.after` of each pool |
| Snapshot schedule, S3 target, CA | variable `etcdSnapshots` |
| Identity renewal | the Secret as before; what is recorded about it goes on the Cluster, not the HarvesterCluster |
| Replace a machine, delete, restore, upgrade in place | unchanged |

**Not offered there, and the page says why: "Start new worker machines at release X".** On other clusters the page
edits the image name inside the machine template after an upgrade in place. On a cluster made from a template the
templates belong to the controller: it would answer an edited template by making a new one from the variables, which
name the old image, and replacing the pool's machines with it. The page shows a note instead: new machines start from
the image the cluster was created with and are brought to the release after they join.

**Upgrade by replacing every machine.** A choice beside the Upgrade button, on these clusters only. The page checks
that the release has a node image on this Harvester and that the catalog knows its Kubernetes version, that nothing
else is upgrading or replacing nodes, that the target is not below what any node runs, and that Cluster API will
accept the step from the version the Cluster records (after upgrades in place that is older than what runs; a step of
two minor versions is refused and the page says so). It then asks the cluster, in a dry run, whether its Lifecycle Manager keeps
`upgradeStrategy` (one that does not know the field would upgrade in place while Cluster API replaces the machines;
the API server drops an unknown field without an error). Then two writes, in this order: the Release with
`upgradeStrategy: Replace` (the Lifecycle Manager then makes no upgrade plans and waits for the nodes), and one patch
of the Cluster that changes `version`, the variable `image` and the release annotation together. Cluster API replaces
the control plane first, then the pools. If the second write fails the page says that the Release is written and no
machine is being replaced. An upgrade in place is not started on these clusters while machines are being replaced, and
it names `upgradeStrategy: InPlace` so that a Release left at `Replace` does not stay that way.

Not built: a view that upgrades several clusters in one action (design in the project's `design/clusterclass.md`).

## The restore page warns about the one unsafe rebuild of a cluster made from a template (0.7.17)

Unit-tested and built; **not run against a management cluster**.

A cluster made from a ClusterClass that was upgraded **in place across a minor version** of Kubernetes cannot be
rebuilt safely after the loss of every control plane machine: the new machines are made with the version and the node
image the Cluster names, which an upgrade in place does not move, so an older Kubernetes would start on the newer data
of the snapshot. A plain cluster has a cure (its control plane template); a class-made cluster has none until it is
upgraded once by replacing its machines.

- **Fact** (`lib/topology.ts`, `rebuildVersionGap`): the Cluster has a class, and the newest Kubernetes version the
  page knows the cluster to run or to have run is a minor (or major) version above `spec.topology.version`. What it
  reads: the kubelets of the nodes, the kubelets the Machine objects record (readable while the cluster is lost), the
  Release applied in place, and the release of the copied snapshot list. A release is read as the Kubernetes version
  it is named after (`1.37.2-32.1-e3p.7` holds 1.37.2).
- **Where it shows:** a warning banner on the Snapshots tab while the cluster is healthy, with the way out (upgrade by
  replacement); a red paragraph in the panel of a lost control plane; a red line in the confirmation of a rebuild.
- **It warns, it does not refuse.** A rebuild stays possible: there may be no other way to the data.
- A patch version apart gives no new warning (the existing "release behind" line covers it); a restore in place is
  not affected and the banner says so.

## The cluster's Harvester credential goes with the cluster (0.7.18)

Unit-tested and built; **not run against a management cluster**.

The create form makes the provider's credential as a Rancher Kubeconfig object of the logged-in user (30 days, for the
Harvester cluster). Nothing owned it: it is a Rancher object outside any namespace, so neither an owner reference to the
Cluster nor Cluster API removes it, and it stayed valid for its full lifetime after the cluster was deleted (lab run L14).

- **When:** after Delete on the cluster page, once the Cluster object is gone (the page reads it every refresh). Not at
  the Delete itself: Cluster API needs the credential to remove the machines and the load balancer on Harvester.
- **What:** one `DELETE /v1/ext.cattle.io.kubeconfigs/<name>`, the name recorded on the cluster
  (`elemental.suse.com/identity-kubeconfig`, read before the delete). Rancher deletes the Kubeconfig's token with it.
- **Only after a check** (`lib/credential.ts`, `identityCleanup`): the object is read back by name and must be a
  kubeconfig for exactly the cluster's Harvester and, where Rancher lists its tokens, hold the recorded token. Anything
  else is left and the page says so. The call can reach nothing but that one Kubeconfig object; `deleteCalls` (the
  Delete itself) still touches no Rancher object.
- **If the page is closed before the cluster is gone**, the credential stays until it expires; the page says that when
  the delete starts. A cluster deleted by `kubectl` keeps the same behaviour as before.
- Not changed: "Renew the credential" makes a new Kubeconfig and leaves the previous one until it expires.

## Rollout controls and chart values in three interactions (0.7.19)

Unit-tested; **not built and not run against a management cluster** (task C54 ran beside a lab run and built nothing).

- **Drain every node.** Under "Drain each node before it is upgraded" a second box, "Also the only node of a role",
  writes `spec.drainEveryNode: true` (Lifecycle Manager 0.3.1-e3p.21 and later). Without it the Lifecycle Manager does
  not drain the only control plane node of a 1 + 2 cluster or the only worker of a 3 + 1 cluster: their pods are
  stopped by the reboot, which J-UPGRADE-04's "with drain on, no pod is killed without eviction" does not allow. It is
  written only with the drain on (the webhook refuses it together with `disableDrain`), and removed with `null` when the
  user unticks it on a Release that has it. The summary line says "drain on for every node".
- **Picker: a skipped Kubernetes minor version is not offered** (J-UPGRADE-09). A catalog entry whose Kubernetes is
  more than one minor above the lowest version a node runs (or, without nodes, above the catalog's version of the
  current release) is listed under "Not offered", reason "its Kubernetes skips a minor version". The Lifecycle
  Manager's webhook refuses the same target when it is typed.
- **Chart values: tab, type, Apply.** The rows of the Chart values tab are the editors: typing into a chart's row makes
  it the chart being changed (the others are locked until Apply or Cancel). The difference to the chart's current values
  is shown under the row as it is typed, and about 0.7 s after the typing stops the change is sent as a dry run
  (`?dryRun=All`, API server and the Lifecycle Manager's webhook). Apply sits in the row and is enabled only when the
  dry run accepted exactly the text in the field (`lib/components.ts`, `valuesApplyState`); a later keystroke voids the
  verdict. The review of 0.7.0 to 0.7.18 is kept, on the same page, without its own button: 6 interactions from the
  cluster list (the cluster, Chart values, Edit values, type, Review change, Apply) become 4, of which 3 on the cluster
  page (Chart values, type, Apply). Refused values are still shown with the webhook's or Helm's error and stay in the
  field for correction.

## Imported Elemental 3 clusters (0.7.21)

- **A cluster Rancher did not create.** A cluster installed without Rancher (by hand, or by any tool) and brought in
  with Rancher's "Import Existing" has no Cluster API objects on the management cluster. The list now also asks every
  visible Rancher cluster that is not `local`, not a Harvester and not one Rancher Turtles made for Cluster API objects
  for the Lifecycle Manager's Release collection, through Rancher's cluster proxy (GET only; a cluster that answers 404
  is asked again every five minutes). Those that answer are listed as imported, with Rancher's name, Kubernetes version
  and the applied release (`lib/imported.ts`). Their page is `.../elemental3/_imported/<Rancher cluster id>`.
- **Its page** shows the release, the valid targets of the catalog, the upgrade checks, the rollout options and the
  upgrade (the same `writeRelease`/`startUpgrade` as for every cluster: one Release in the cluster, through Rancher), and
  the chart values. Machine pools, scaling, machine replacement, provisioning steps, certificate rotation, snapshots and
  restore, conditions, events and delete need the Cluster API objects and are not shown; a banner says why. Nothing on
  the management cluster is read or written for such a cluster.
- **Without a Release** the page cannot know which release the nodes were installed from. It says so and hints at the
  catalog releases with the Kubernetes version the nodes run. Choosing the installed release and "Upgrade" records it;
  a newer one upgrades. The Lifecycle Manager checks the choice against every node's release marker first (check
  "Installed release") and refuses an older release or another line.
- **Two text defects (L50):** the check "Installed release" of the Lifecycle Manager had no text and showed its raw
  key (an unknown check now shows its own name); the rollout note and the failure note showed `&quot;` (escaped twice).

## Trial boot fallbacks, and the list without refused requests (0.7.22)

- **A node that fell back from its trial boot** (Lifecycle Manager 0.3.1-e3p.23, `status.trialFallbacks`): the Release
  section shows a red banner "One node fell back from the trial boot of the new operating system: the upgrade stops
  here" with each node, its phase and what the node reported (the OS image tried, the snapshot it is back on, the boot
  assessment's cause). The node runs its previous operating system; the page says how to go on (a later release).
- **List page** (L51 E2): the Cluster API clusters are read through Rancher's own API (`/v1/cluster.x-k8s.io.cluster`),
  which returns those of every namespace the user may list them in, in one request. Before, a user without the right
  in all namespaces asked each visible namespace and got one refused (403) request per namespace without it (about 9
  per load for the tenant once an imported cluster added its project namespaces). The other kinds are read in the
  namespaces of the clusters found. If Rancher does not answer, the list goes namespace by namespace as before.
- **Texts** (L51 E1, E3): the list description shows "Import Existing" with real quotes (a jest test now scans every
  page and component for texts with quotes that are not taken raw); the Chart values tab of a cluster Rancher has
  imported but does not reach now says so, instead of "They appear when Rancher has imported the cluster".
