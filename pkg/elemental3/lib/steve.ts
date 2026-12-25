/**
 * C58 (L51 E2): Rancher's own API (Steve) on the management cluster lists the objects of a kind in every namespace the
 * user may list them in, in one request, and leaves the other namespaces out without a refusal. Asking each visible
 * namespace through the Kubernetes API instead sent one refused (403) request per namespace without that right.
 */

export interface ApiKind {
  group: string;
  version: string;
  resource: string;
  kind: string;
}

/** Steve's type of a kind: "<group>.<kind in lower case>", or the lower-case kind of the core group */
export function steveType(api: ApiKind): string {
  const kind = `${ api.kind || '' }`.toLowerCase();

  return api.group ? `${ api.group }.${ kind }` : kind;
}

/** The path of the collection of a kind in Steve, without managedFields */
export function steveCollectionPath(api: ApiKind): string {
  return `/v1/${ steveType(api) }?exclude=metadata.managedFields`;
}

/**
 * The objects of a Steve collection answer, as the Kubernetes API has them. Steve adds `id`, `type`, `links` and its
 * own fields beside metadata, spec and status; those are left as they are. null when the answer is not a collection.
 */
export function steveItems(answer: any): any[] | null {
  const data = answer?.data;

  if (!Array.isArray(data)) {
    return null;
  }

  return data.filter((o: any) => !!o?.metadata?.name);
}
