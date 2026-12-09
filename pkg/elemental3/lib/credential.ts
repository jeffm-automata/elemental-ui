/**
 * The credential the Harvester provider uses for a cluster (J-DEPLOY-04, J-TENANCY-04).
 *
 * The create form writes it as the identity Secret of the cluster: a kubeconfig of the user who created the
 * cluster, for the Harvester cluster, reached through Rancher. Its token is a Rancher token of that user. Rancher
 * gives such a token a lifetime, the provider cannot renew it, and when it has expired Cluster API can no longer
 * create, replace or delete the machines of the cluster (the cluster itself keeps running).
 *
 * What a tenant may do with Secrets on the management cluster decides how this works (second lab run): CREATE and
 * DELETE, but not get, list, update or patch. So:
 *
 *  - the Secret is never read. The NAME of the token (not its secret part) is written on the HarvesterCluster when
 *    the Secret is written (annotation IDENTITY_TOKEN_ANNOTATION), and the token's expiry is read from Rancher's
 *    token object for that name (GET /v3/tokens/<name>, which a user may read for their own tokens);
 *  - the credential is renewed by DELETING the Secret and CREATING it again with a new kubeconfig of the logged-in
 *    user, never by a patch. Between the two requests the provider has no credential; it retries by itself.
 *    Then the annotation is set to the new token's name (a patch of the HarvesterCluster).
 */

/** Warn this many days before the token expires. */
import {
  IDENTITY_EXPIRES_ANNOTATION, IDENTITY_KUBECONFIG_ANNOTATION, IDENTITY_TOKEN_ANNOTATION, IdentityRecord, identityAnnotations, identityRecord, identityTokenName
} from './objects';

export const EXPIRY_WARNING_DAYS = 14;

export interface IdentityToken {
  /** Rancher token name, e.g. kubeconfig-u-abcde12345 or token-x7k2p; '' when the kubeconfig carries no Rancher token */
  name: string;
  /** Server URL of the kubeconfig */
  server: string;
  /** True when the kubeconfig goes through Rancher (/k8s/clusters/<id>) */
  throughRancher: boolean;
}

/** Reads the token name and the server out of a kubeconfig text. The secret part of the token is dropped at once. */
export function identityToken(kubeconfig: string): IdentityToken {
  const text = `${ kubeconfig || '' }`;
  const server = (/^\s*server:\s*["']?([^\s"']+)/m.exec(text) || [])[1] || '';

  return {
    name: identityTokenName(text), server, throughRancher: /\/k8s\/clusters\/[^/\s]+/.test(server)
  };
}

/**
 * The token of a cluster's identity as the HarvesterCluster names it. null: the object says nothing (a cluster
 * created before 0.7.14, by a script, or from Git), so the expiry is not known until the credential is renewed here.
 */
export function recordedToken(infraCluster: any): IdentityToken | null {
  const name = `${ infraCluster?.metadata?.annotations?.[IDENTITY_TOKEN_ANNOTATION] || '' }`.trim();

  return name ? {
    name, server: '', throughRancher: true
  } : null;
}

/**
 * What the HarvesterCluster says about its identity. `expiresAt` is what Rancher stated when the identity was made
 * (0.7.15): with it nothing has to be asked. Without it, `tokenPath` is where Rancher shows the token named on the
 * object: /v3/tokens/<name>, or /v1/ext.cattle.io.tokens/<name> for a token whose name starts with ext/.
 * The path is only ever READ.
 */
export function recordedIdentity(infraCluster: any): { token: IdentityToken | null; kubeconfig: string; expiresAt: string; tokenPath: string } {
  const a = infraCluster?.metadata?.annotations || {};
  const token = recordedToken(infraCluster);
  const expiresAt = `${ a[IDENTITY_EXPIRES_ANNOTATION] || '' }`.trim();
  const bare = token ? token.name.replace(/^ext\//, '') : '';

  return {
    token,
    kubeconfig: `${ a[IDENTITY_KUBECONFIG_ANNOTATION] || '' }`.trim(),
    expiresAt:  Number.isNaN(new Date(expiresAt).getTime()) ? '' : expiresAt,
    tokenPath:  !token || !/^[a-z0-9][-a-z0-9.]*$/i.test(bare) ? '' : (token.name.startsWith('ext/') ? `/v1/ext.cattle.io.tokens/${ bare }` : `/v3/tokens/${ bare }`),
  };
}

export type CredentialState = 'valid' | 'expiring' | 'expired' | 'noExpiry' | 'unknown';

export interface Credential {
  state: CredentialState;
  /** Why the state is unknown: 'notRecorded' (the HarvesterCluster does not name the token), 'token' (Rancher does not show the token: not this user's, or deleted) */
  unknownBecause?: 'notRecorded' | 'token';
  tokenName: string;
  expiresAt: string;
  /** Whole days left; negative when expired; null when not known or without expiry */
  daysLeft: number | null;
}

/**
 * The state of the credential from the token object Rancher returned (null: it could not be read), or from
 * `{ expiresAt }` as the HarvesterCluster records it. Rancher states `expired` and `expiresAt`; a token without a
 * lifetime has an empty expiresAt.
 */
export function credentialState(token: IdentityToken | null, tokenObject: any, now: Date = new Date()): Credential {
  const base = {
    tokenName: token?.name || '', expiresAt: '', daysLeft: null
  };

  if ((!token || !token.name) && !tokenObject?.expiresAt) {
    return {
      ...base, state: 'unknown', unknownBecause: 'notRecorded'
    };
  }
  if (!tokenObject) {
    return {
      ...base, state: 'unknown', unknownBecause: 'token'
    };
  }
  // Rancher's v3 token states expiresAt and expired at the top; an ext token states them in its status
  const expiresAt = `${ tokenObject.expiresAt || tokenObject.status?.expiresAt || '' }`;

  if (!expiresAt) {
    return { ...base, state: (tokenObject.expired ?? tokenObject.status?.expired) === true ? 'expired' : 'noExpiry' };
  }
  const ms = new Date(expiresAt).getTime() - now.getTime();
  const daysLeft = Number.isNaN(ms) ? null : Math.floor(ms / 86400000);
  const expired = (tokenObject.expired ?? tokenObject.status?.expired) === true || (!Number.isNaN(ms) && ms <= 0);

  return {
    ...base, expiresAt, daysLeft, state: expired ? 'expired' : (daysLeft !== null && daysLeft < EXPIRY_WARNING_DAYS ? 'expiring' : 'valid')
  };
}

/**
 * The identity Secret with a new kubeconfig, to CREATE after the old one was deleted. Owned by the Cluster, as the
 * create form writes it, so that it is deleted with the cluster.
 */
export function renewedIdentity(name: string, namespace: string, kubeconfig: string, cluster: any, labels: Record<string, string> = {}): any {
  const owner = cluster?.metadata?.uid ? [{
    apiVersion: cluster.apiVersion, kind: cluster.kind, name: cluster.metadata.name, uid: cluster.metadata.uid
  }] : undefined;

  return {
    apiVersion: 'v1',
    kind:       'Secret',
    metadata:   {
      name, namespace, labels, ...(owner ? { ownerReferences: owner } : {})
    },
    type:       'Opaque',
    stringData: { kubeconfig },
  };
}

/**
 * The merge patch that records a renewed identity on the HarvesterCluster. An annotation the new identity does not
 * give is removed (null), so that nothing of the old one stays.
 */
export function recordIdentityPatch(id: IdentityRecord): any {
  const known = identityAnnotations(id);
  const annotations: Record<string, string | null> = {};

  [IDENTITY_TOKEN_ANNOTATION, IDENTITY_KUBECONFIG_ANNOTATION, IDENTITY_EXPIRES_ANNOTATION].forEach((k) => {
    annotations[k] = known[k] || null;
  });

  return { metadata: { annotations } };
}

/** Body of the request that makes a kubeconfig for one cluster as the logged-in user (Rancher 2.12 and later). */
export const KUBECONFIG_COLLECTION = '/v1/ext.cattle.io.kubeconfigs';

export function kubeconfigRequest(clusterId: string): any {
  return { type: 'ext.cattle.io.kubeconfig', spec: { clusters: [clusterId], includeDefaultEntry: false } };
}

/**
 * Makes the identity for a cluster on the given Harvester: a new kubeconfig of the logged-in user. Rancher is asked
 * for a Kubeconfig object (what its own "Download KubeConfig" does), because the answer says when it expires and
 * what it is called; where that is not available, the cluster's own generateKubeConfig is used and only the token's
 * name is known. `post` sends a request with the extension's own options (lib/request.ts): it never logs the user out.
 */
export async function makeIdentity(harvesterCluster: any, post: (url: string, data: any) => Promise<any>): Promise<IdentityRecord> {
  try {
    const record = identityRecord(await post(KUBECONFIG_COLLECTION, kubeconfigRequest(harvesterCluster.id)));

    if (record.kubeconfig) {
      return record;
    }
  } catch (e) {
    // an older Rancher, or the type is not offered to this user: the way that worked before
  }
  const kubeconfig = await harvesterCluster.generateKubeConfig();

  if (!kubeconfig) {
    throw new Error('empty kubeconfig');
  }

  return {
    kubeconfig, name: '', expiresAt: ''
  };
}
