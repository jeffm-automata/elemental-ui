/**
 * New machines of an upgraded cluster should start at the cluster's release (finding F5; design note
 * design/node-image-per-release.md of the project, option A).
 *
 * An upgrade in place changes the nodes and not the machine templates on the management cluster: they keep
 * naming the node image the cluster was created with, so a machine made later (scale-up, replacement, rebuild)
 * boots the older release and is upgraded after it joined. This module finds the node image of the cluster's
 * release on the cluster's Harvester and writes its name into the existing HarvesterMachineTemplate.
 *
 * Where "release X has node image Y on this Harvester" lives: on the image itself, in the annotation the create
 * form already reads (elemental.suse.com/release-manifest, set by whoever imports the image). It is a fact about
 * one infrastructure, the image object is the only thing that exists once per infrastructure and release, the
 * tenant can read it, and no new object or controller is needed. The release catalog on the management cluster
 * describes releases, not what a particular Harvester holds.
 *
 * Who writes: this page, on the tenant's click, after the Release reports applied. The tenant may patch machine
 * templates (and may not patch Machines: nothing here depends on choosing a machine). Cluster API and the RKE2
 * provider compare the template's NAME, not its content, and the Harvester provider has no webhook on templates
 * (read in their sources; run once on a worker template, reports/L2.md): no existing machine is replaced, the next
 * machine is cloned from the edited template.
 *
 * Worker templates only. The control plane template is behind CONTROL_PLANE_TEMPLATE_EDIT, which is off: nobody
 * has tried whether the RKE2 provider leaves the existing control plane machines alone when the content of
 * their template changes. No imports of the page: plain data in, plain data out.
 */
import { ReleaseRef, parseManifestRef } from './release';

/** The annotation of a Harvester image that names the release manifest it was built from */
export const NODE_IMAGE_RELEASE_ANNOTATION = 'elemental.suse.com/release-manifest';

/** Off until the trial on a control plane template has been run in the lab (reports/C3B.md). */
export const CONTROL_PLANE_TEMPLATE_EDIT = false;

export interface NodeImage {
  /** <namespace>/<name>, as a machine template names an image */
  name: string;
  displayName: string;
  created: string;
}

function repositoryName(registry: string): string {
  return `${ registry || '' }`.replace(/^oci:\/\//, '').replace(/\/+$/, '').split('/').pop() || '';
}

/**
 * Imported disk images of the given Harvester namespace that say they were built from the release: same
 * version and same manifest repository name (the registry host may differ: a mirror serves the same release).
 * Newest first. Images without the annotation say nothing and are never chosen.
 */
export function nodeImagesOfRelease(images: any[] | null | undefined, release: ReleaseRef | null, vmNamespace: string): NodeImage[] {
  if (!release?.version) {
    return [];
  }

  return (images || [])
    .filter((i) => (i?.status?.conditions || []).some((c: any) => c.type === 'Imported' && c.status === 'True'))
    .filter((i) => !vmNamespace || i?.metadata?.namespace === vmNamespace)
    .filter((i) => {
      const built = parseManifestRef(`${ i?.metadata?.annotations?.[NODE_IMAGE_RELEASE_ANNOTATION] || '' }`.trim());

      return !!built && built.version === release.version && (!release.registry || repositoryName(built.registry) === repositoryName(release.registry));
    })
    .map((i) => ({
      name:        `${ i.metadata?.namespace }/${ i.metadata?.name }`,
      displayName: `${ i.spec?.displayName || i.metadata?.name || '' }`,
      created:     `${ i.metadata?.creationTimestamp || '' }`,
    }))
    .sort((a, b) => b.created.localeCompare(a.created) || a.name.localeCompare(b.name));
}

export interface TemplateImage {
  /** Index in spec.template.spec.volumes */
  index: number;
  imageName: string;
}

/** The volumes of a HarvesterMachineTemplate that are made from an image. */
export function templateImages(template: any): TemplateImage[] {
  const volumes = template?.spec?.template?.spec?.volumes;

  return (Array.isArray(volumes) ? volumes : [])
    .map((v: any, index: number) => ({ index, imageName: `${ v?.imageName || '' }` }))
    .filter((v: TemplateImage) => !!v.imageName);
}

/**
 * JSON patch that makes the template's image volume name `imageName`. Each replace is preceded by a test of
 * the value that was read, so a template somebody changed meanwhile is refused by the API server and not
 * overwritten. null when there is nothing to change or the template cannot be edited safely: it has no image
 * volume, or more than one (which of them is the system disk is not this page's to guess).
 */
export function templateImagePatch(template: any, imageName: string): any[] | null {
  const have = templateImages(template);

  if (have.length !== 1 || !imageName || have[0].imageName === imageName) {
    return null;
  }
  const path = `/spec/template/spec/volumes/${ have[0].index }/imageName`;

  return [{
    op: 'test', path, value: have[0].imageName
  }, {
    op: 'replace', path, value: imageName
  }];
}

export interface PoolTemplate {
  role: 'controlPlane' | 'worker';
  /** Pool name, for the texts */
  pool: string;
  templateName: string;
  template: any;
}

export interface TemplateEdit {
  role: 'controlPlane' | 'worker';
  pool: string;
  templateName: string;
  from: string;
  /** null: nothing to send for this template */
  patch: any[] | null;
  /** current: names the image already. stale: can be edited. off: control plane, switch off. unsupported: not exactly one image volume */
  state: 'current' | 'stale' | 'off' | 'unsupported';
}

export interface NodeImagePlan {
  /**
   * none: nothing to say (no applied release, an upgrade is running, or every template is current).
   * noImage: templates are behind and this Harvester has no node image of the release: new machines are
   *          upgraded after they join, as before.
   * ready: at least one worker template can be pointed at the image.
   * controlPlaneOnly: the worker templates are current, the control plane template is behind and is not edited.
   */
  state: 'none' | 'noImage' | 'ready' | 'controlPlaneOnly';
  release: string;
  image: NodeImage | null;
  edits: TemplateEdit[];
}

/**
 * What to do about the machine templates of a cluster whose Release is applied. `applied` is the release the
 * Lifecycle Manager reports (version and repository); `busy` is true while an upgrade, a restore or a rollout
 * is running: nothing is offered then.
 */
export function nodeImagePlan(applied: ReleaseRef | null, pools: PoolTemplate[], images: any[] | null | undefined, vmNamespace: string, busy: boolean, controlPlaneEdit = CONTROL_PLANE_TEMPLATE_EDIT): NodeImagePlan {
  const none: NodeImagePlan = {
    state: 'none', release: applied?.version || '', image: null, edits: []
  };

  if (!applied?.version || busy || !(pools || []).length) {
    return none;
  }
  const candidates = nodeImagesOfRelease(images, applied, vmNamespace);
  const names = candidates.map((c) => c.name);
  // A template that already names ANY image of the release is current, not only the newest one
  const isCurrent = (t: any) => templateImages(t).length > 0 && templateImages(t).every((v) => names.includes(v.imageName));
  const image = candidates[0] || null;
  const edits: TemplateEdit[] = (pools || []).filter((p) => !!p.template).map((p) => {
    const have = templateImages(p.template);
    const from = have.map((v) => v.imageName).join(', ');
    const base = {
      role: p.role, pool: p.pool, templateName: p.templateName, from
    };

    if (image && isCurrent(p.template)) {
      return {
        ...base, patch: null, state: 'current' as const
      };
    }
    if (have.length !== 1) {
      return {
        ...base, patch: null, state: 'unsupported' as const
      };
    }
    if (p.role === 'controlPlane' && !controlPlaneEdit) {
      return {
        ...base, patch: null, state: 'off' as const
      };
    }

    return {
      ...base, patch: image ? templateImagePatch(p.template, image.name) : null, state: 'stale' as const
    };
  });
  const behind = edits.filter((e) => e.state !== 'current');

  if (!image) {
    // Without an image of the release nobody can say whether the templates are behind: say so only when the
    // cluster's templates name something (they always do) and the release has no image here.
    return {
      ...none, state: edits.length ? 'noImage' : 'none', edits
    };
  }
  if (!behind.length) {
    return {
      ...none, image, edits
    };
  }

  return {
    state: edits.some((e) => e.state === 'stale' && !!e.patch) ? 'ready' : 'controlPlaneOnly', release: applied.version, image, edits
  };
}
