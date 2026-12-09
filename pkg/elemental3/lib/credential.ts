/**
 * The credential the Harvester provider uses for a cluster (J-DEPLOY-04, J-TENANCY-04).
 *
 * The create form writes it as the identity Secret of the cluster: a kubeconfig of the user who created the
 * cluster, for the Harvester cluster, reached through Rancher. Its token is a Rancher token of that user. Rancher
 * gives such a token a lifetime, the provider cannot renew it, and when it has expired Cluster API can no longer
 * create, replace or delete the machines of the cluster (the cluster itself keeps running). Nothing showed that.
 *
 * What this module reads: the token's name out of the kubeconfig, and the token object Rancher keeps for it
 * (GET /v3/tokens/<name>, which a user may read for their own tokens; the secret part of the token is never
 * needed for that). What it writes: the same Secret with a new kubeconfig of the logged-in user (one patch).
 */

/** Warn this many days before the token expires. */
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
  const token = (/^\s*token:\s*["']?([^\s"']+)/m.exec(text) || [])[1] || '';
  const name = /^[a-z0-9][-a-z0-9]*:[^\s]+$/i.test(token) ? token.split(':')[0] : '';

  return {
    name, server, throughRancher: /\/k8s\/clusters\/[^/\s]+/.test(server)
  };
}

/** The kubeconfig out of the identity Secret as the API returns it (data is base64). '' when it has none. */
export function identityKubeconfig(secret: any, decode: (b64: string) => string = (b) => atob(b)): string {
  const data = secret?.data?.kubeconfig;

  if (!data) {
    return `${ secret?.stringData?.kubeconfig || '' }`;
  }
  try {
    return decode(data);
  } catch (e) {
    return '';
  }
}

export type CredentialState = 'valid' | 'expiring' | 'expired' | 'noExpiry' | 'unknown';

export interface Credential {
  state: CredentialState;
  /** Why the state is unknown: 'secret' (the Secret cannot be read), 'notRancher' (no Rancher token in it), 'token' (Rancher does not show the token: not this user's, or deleted) */
  unknownBecause?: 'secret' | 'notRancher' | 'token';
  tokenName: string;
  expiresAt: string;
  /** Whole days left; negative when expired; null when not known or without expiry */
  daysLeft: number | null;
}

/**
 * The state of the credential from the token object Rancher returned (null: it could not be read).
 * Rancher states `expired` and `expiresAt`; a token without a lifetime has an empty expiresAt.
 */
export function credentialState(token: IdentityToken | null, tokenObject: any, now: Date = new Date()): Credential {
  const base = {
    tokenName: token?.name || '', expiresAt: '', daysLeft: null
  };

  if (!token) {
    return {
      ...base, state: 'unknown', unknownBecause: 'secret'
    };
  }
  if (!token.name) {
    return {
      ...base, state: 'unknown', unknownBecause: 'notRancher'
    };
  }
  if (!tokenObject) {
    return {
      ...base, state: 'unknown', unknownBecause: 'token'
    };
  }
  const expiresAt = `${ tokenObject.expiresAt || '' }`;

  if (!expiresAt) {
    return { ...base, state: tokenObject.expired === true ? 'expired' : 'noExpiry' };
  }
  const ms = new Date(expiresAt).getTime() - now.getTime();
  const daysLeft = Number.isNaN(ms) ? null : Math.floor(ms / 86400000);
  const expired = tokenObject.expired === true || (!Number.isNaN(ms) && ms <= 0);

  return {
    ...base, expiresAt, daysLeft, state: expired ? 'expired' : (daysLeft !== null && daysLeft < EXPIRY_WARNING_DAYS ? 'expiring' : 'valid')
  };
}

/** The merge patch that replaces the kubeconfig of the identity Secret. */
export function renewPatch(kubeconfig: string): any {
  return { stringData: { kubeconfig } };
}
