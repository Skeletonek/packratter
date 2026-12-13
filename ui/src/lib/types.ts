/** Shapes shared between the pages — the API is the single source of truth. */

export interface Env {
  id: string;
  name: string;
  archs: string | null;
  targets: Target[];
}

export interface Target {
  id: string;
  suite: string;
  codename: string;
  label: string;
  arches: string[];
}

export interface Repo {
  id: string;
  name: string;
  type: string;
  createdAt: number;
  envs: Env[];
  packageCount: number;
  /** flatpak only: 'env' or 'bundle' branch naming. */
  branchMode?: string;
  /** readable by every signed-in user without an explicit grant */
  allUsers?: boolean;
}

export interface Package {
  filename: string;
  version: string | null;
  arch: string | null;
  size: number | null;
  status: string;
  createdAt: number;
  targetSuite: string | null;
}

export interface Member {
  login: string;
  displayName: string | null;
  role: string;
}

export interface KeyRepo {
  repo: string;
  repoType: string;
  active: boolean;
}

export interface KeyRow {
  id: string;
  label: string;
  fingerprint: string;
  source: string;
  algorithm: string | null;
  /** Epoch milliseconds; null = never expires. */
  createdAt: number;
  expiresAt: number | null;
  expiryStatus: string;
  publicKey: string;
  repos: KeyRepo[];
}

export interface ActiveKey {
  fingerprint: string;
  label: string;
  expiresAt: number | null;
  status: string;
}

export interface JobInfo {
  id: string;
  status: string;
  log: string;
  errorCode: string | null;
  errorMessage: string | null;
  /** Epoch milliseconds. */
  createdAt: number;
}

/** deb/rpm environments serve one target per suite; the others use plain arches. */
export function usesTargets(type: string): boolean {
  return type === 'deb' || type === 'rpm';
}

export const EXPIRY_CHOICES: { label: string; months: number }[] = [
  { label: '6 months', months: 6 },
  { label: '1 year', months: 12 },
  { label: '2 years', months: 24 },
  { label: '5 years', months: 60 },
  { label: 'never', months: 0 },
];

export const DEFAULT_KEY_EXPIRY_MONTHS = 24;
