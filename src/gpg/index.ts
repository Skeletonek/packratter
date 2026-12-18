import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { config } from '../config.js';
import { run, CommandError } from '../lib/exec.js';
import { nowSeconds } from '../lib/time.js';

/** Warning badges appear this many seconds before a key expires. */
export const KEY_EXPIRY_WARN_SECONDS = 90 * 86400;

/** Newly generated keys default to a two-year expiry (730 days). */
export const DEFAULT_KEY_EXPIRY_SECONDS = 730 * 86400;

/** Months → epoch-second expiry, shared by every generate-key route. */
export function keyExpiryFromMonths(months?: number): number | null {
  if (months === undefined) return nowSeconds() + DEFAULT_KEY_EXPIRY_SECONDS;
  if (months === 0) return null;
  return nowSeconds() + months * 30 * 86400;
}

/** One homedir and one passphrase file per key (the pool), not per repo. */
export function gpgHome(keyId: string): string {
  // Resolve relative paths against the server working directory so spawnSync
  // with a different cwd still finds the keyring.
  return resolve(config.GPG_ROOT, keyId);
}

/** Passphrase for a key, one mode-600 file per key. */
export function passphraseFile(keyId: string): string {
  return join(dirname(resolve(config.GPG_ROOT)), 'passphrases', keyId);
}

function signPassphraseArgs(keyId: string): string[] {
  const file = passphraseFile(keyId);
  return existsSync(file) ? ['--passphrase-file', file] : ['--passphrase', ''];
}

export function ensureGpgHome(keyId: string): string {
  const dir = gpgHome(keyId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function gpgArgs(keyId: string): string[] {
  return ['--homedir', gpgHome(keyId)];
}

function gpgEnv(keyId: string): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: 'C', GNUPGHOME: gpgHome(keyId) };
}

export interface SigningKey {
  id: string;
  fingerprint: string;
  label: string;
  /** Epoch seconds; null = never expires. */
  expiresAt: number | null;
}

export function keyRowByFingerprint(fingerprint: string): SigningKey | undefined {
  const row = db
    .select()
    .from(schema.gpgKeys)
    .where(eq(schema.gpgKeys.fingerprint, fingerprint))
    .all()[0];
  if (!row) return undefined;
  return { id: row.id, fingerprint: row.fingerprint, label: row.label, expiresAt: row.expiresAt };
}

/** The one key that currently signs a repo's metadata. */
export function activeRepoKey(repoId: string): SigningKey | undefined {
  const row = db
    .select()
    .from(schema.repoKeys)
    .innerJoin(schema.gpgKeys, eq(schema.repoKeys.keyId, schema.gpgKeys.id))
    .where(and(eq(schema.repoKeys.repoId, repoId), eq(schema.repoKeys.active, true)))
    .all()[0];
  if (!row) return undefined;
  return {
    id: row.gpg_keys.id,
    fingerprint: row.gpg_keys.fingerprint,
    label: row.gpg_keys.label,
    expiresAt: row.gpg_keys.expiresAt,
  };
}

export function keyExpiryStatus(expiresAt: number | null): 'never' | 'ok' | 'expiring' | 'expired' {
  if (expiresAt === null) return 'never';
  const now = nowSeconds();
  if (expiresAt <= now) return 'expired';
  if (expiresAt <= now + KEY_EXPIRY_WARN_SECONDS) return 'expiring';
  return 'ok';
}

async function runSign(
  keyId: string,
  fingerprint: string,
  args: string[],
  input: string,
  output: string,
  log: (line: string) => void,
): Promise<void> {
  try {
    await run(
      'gpg',
      [
        '--batch',
        '--pinentry-mode',
        'loopback',
        ...signPassphraseArgs(keyId),
        '--default-key',
        fingerprint,
        '--yes',
        ...args,
        '-o',
        output,
        input,
      ],
      { env: gpgEnv(keyId) },
      log,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CommandError(
      `gpg signing failed for ${input}: ${message}`,
      err instanceof CommandError ? err.code : 'COMMAND_FAILED',
    );
  }
}

export async function detachSign(
  fingerprint: string,
  input: string,
  output: string,
  log: (line: string) => void,
  armored = false,
): Promise<void> {
  const key = keyRowByFingerprint(fingerprint);
  if (!key) throw new Error(`no key with fingerprint ${fingerprint}`);
  await runSign(
    key.id,
    fingerprint,
    armored ? ['--armor', '--detach-sign'] : ['--detach-sign'],
    input,
    output,
    log,
  );
}

export async function clearSign(
  fingerprint: string,
  input: string,
  output: string,
  log: (line: string) => void,
): Promise<void> {
  const key = keyRowByFingerprint(fingerprint);
  if (!key) throw new Error(`no key with fingerprint ${fingerprint}`);
  await runSign(key.id, fingerprint, ['--clearsign'], input, output, log);
}

export function repoFingerprint(repoId: string): string | undefined {
  return activeRepoKey(repoId)?.fingerprint;
}

export function publicKey(repoId: string): string | undefined {
  const key = db
    .select({ publicArmored: schema.gpgKeys.publicArmored })
    .from(schema.repoKeys)
    .innerJoin(schema.gpgKeys, eq(schema.repoKeys.keyId, schema.gpgKeys.id))
    .where(and(eq(schema.repoKeys.repoId, repoId), eq(schema.repoKeys.active, true)))
    .all()[0];
  return key?.publicArmored;
}

/** Any key ever linked to the repo — including replaced ones kept for transition. */
export function publicKeyByFingerprint(repoId: string, fingerprint: string): string | undefined {
  const key = db
    .select({ publicArmored: schema.gpgKeys.publicArmored })
    .from(schema.repoKeys)
    .innerJoin(schema.gpgKeys, eq(schema.repoKeys.keyId, schema.gpgKeys.id))
    .where(and(eq(schema.repoKeys.repoId, repoId), eq(schema.gpgKeys.fingerprint, fingerprint)))
    .all()[0];
  return key?.publicArmored;
}

/** Formats an epoch-second expiry as the ISO date gpg --quick-* flags accept. */
function isoExpiry(expiresAt: number): string {
  const date = new Date(expiresAt * 1000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  // gpg rejects a date that is not strictly in the future; anything closer
  // than midnight lands on tomorrow.
  return date <= today ? new Date(Date.now() + 86400 * 1000).toISOString().slice(0, 10) : date;
}

/**
 * Reads the first primary-key line's expiry from a colon listing; null =
 * never. Matches `pub:` (public listings) and `sec:` (secret listings).
 */
function colonExpiry(stdout: string): number | null {
  const line = stdout.split('\n').find((l) => l.startsWith('pub:') || l.startsWith('sec:'));
  if (!line) return null;
  const expiry = line.split(':')[6] ?? '';
  return expiry ? Number(expiry) || null : null;
}

export interface GeneratedKey {
  id: string;
  fingerprint: string;
  expiresAt: number | null;
}

/** Creates a pool key with its own homedir; not yet linked to any repo. */
export function generateSigningKey(opts: {
  label?: string;
  /** Epoch seconds; null/undefined = never expires. */
  expiresAt?: number | null;
}): GeneratedKey {
  const id = randomUUID();
  ensureGpgHome(id);

  const uid =
    `Packratter ${opts.label ?? ''}`.replace(/[<>\r\n]/g, ' ').trim() ||
    `Packratter ${id.slice(0, 8)}`;
  const result = spawnSync(
    'gpg',
    [
      ...gpgArgs(id),
      '--batch',
      '--passphrase',
      '',
      '--quick-gen-key',
      uid,
      'default',
      'default',
      opts.expiresAt ? isoExpiry(opts.expiresAt) : 'never',
    ],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
  );
  if (result.status !== 0) {
    throw new Error(`gpg key generation failed: ${result.stderr}`);
  }

  const fingerprint = listFingerprint(id);
  const pub = exportPublic(id, fingerprint);
  // gpg has the final say on the expiry (ISO dates truncate to whole days).
  const actualExpiry = opts.expiresAt ? keyExpiryFromHomedir(id) : null;

  db.insert(schema.gpgKeys)
    .values({
      id,
      fingerprint,
      publicArmored: pub,
      label: opts.label ?? '',
      expiresAt: actualExpiry,
      source: 'generated',
      createdAt: nowSeconds(),
    })
    .run();
  return { id, fingerprint, expiresAt: actualExpiry };
}

/** The real expiry gpg recorded for the key in its homedir; null = never. */
function keyExpiryFromHomedir(keyId: string): number | null {
  const list = spawnSync('gpg', [...gpgArgs(keyId), '--with-colons', '--list-keys'], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (list.status !== 0) return null;
  return colonExpiry(list.stdout);
}

export interface ImportedKey {
  id: string;
  fingerprint: string;
  expiresAt: number | null;
}

/**
 * Imports an armored private key into the pool with a fresh per-key homedir.
 * Validates at import time — secret key present, passphrase correct (test
 * sign) — so a bad key fails here instead of at the first rebuild. An optional
 * passphrase is stored in a mode-600 file that runSign picks up.
 */
export function importSigningKey(opts: {
  armoredPrivate: string;
  passphrase?: string;
  label?: string;
}): ImportedKey {
  const id = randomUUID();
  // Fresh homedir: nothing from previous keys of the same repo leaks in.
  rmSync(gpgHome(id), { recursive: true, force: true });
  ensureGpgHome(id);

  const imp = spawnSync('gpg', [...gpgArgs(id), '--batch', '--import'], {
    encoding: 'utf8',
    input: opts.armoredPrivate,
    env: { ...process.env, LC_ALL: 'C' },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (imp.status !== 0) {
    throw new Error(`gpg import failed: ${imp.stderr}`);
  }

  const secret = spawnSync('gpg', [...gpgArgs(id), '--with-colons', '--list-secret-keys'], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  const fingerprint = secret.stdout
    .split('\n')
    .find((line) => line.startsWith('fpr'))
    ?.split(':')[9];
  if (secret.status !== 0 || !fingerprint) {
    throw new Error('imported data contains no usable secret key');
  }

  const expiresAt = colonExpiry(secret.stdout);

  if (opts.passphrase !== undefined) {
    storePassphrase(id, opts.passphrase);
  } else {
    clearPassphrase(id);
  }

  // Prove the key really signs with the given passphrase before wiring it in.
  const probe = join(gpgHome(id), 'probe');
  writeFileSync(probe, 'packratter key probe');
  try {
    const sig = spawnSync(
      'gpg',
      [
        ...gpgArgs(id),
        '--batch',
        '--pinentry-mode',
        'loopback',
        ...signPassphraseArgs(id),
        '--default-key',
        fingerprint,
        '--detach-sign',
        '-o',
        `${probe}.sig`,
        probe,
      ],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
    );
    if (sig.status !== 0) {
      throw new Error('key cannot sign — wrong passphrase?');
    }
  } finally {
    rmSync(probe, { force: true });
    rmSync(`${probe}.sig`, { force: true });
  }

  const pub = exportPublic(id, fingerprint);

  db.insert(schema.gpgKeys)
    .values({
      id,
      fingerprint,
      publicArmored: pub,
      label: opts.label ?? '',
      expiresAt,
      source: 'imported',
      createdAt: nowSeconds(),
    })
    .run();
  return { id, fingerprint, expiresAt };
}

function listFingerprint(keyId: string): string {
  const list = spawnSync('gpg', [...gpgArgs(keyId), '--with-colons', '--list-keys'], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  const fingerprint = list.stdout
    .split('\n')
    .find((line) => line.startsWith('fpr'))
    ?.split(':')[9];
  if (list.status !== 0 || !fingerprint) {
    throw new Error('could not determine key fingerprint');
  }
  return fingerprint;
}

function exportPublic(keyId: string, fingerprint: string): string {
  const pub = spawnSync('gpg', [...gpgArgs(keyId), '--armor', '--export', fingerprint], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (pub.status !== 0) {
    throw new Error(`gpg public key export failed: ${pub.stderr}`);
  }
  return pub.stdout;
}

function isActiveAnywhere(keyId: string): boolean {
  return (
    db
      .select({ repoId: schema.repoKeys.repoId })
      .from(schema.repoKeys)
      .where(and(eq(schema.repoKeys.keyId, keyId), eq(schema.repoKeys.active, true)))
      .all().length > 0
  );
}

/** Drops the private material of a key that no longer signs anything. */
export function dropPrivateKey(keyId: string): void {
  rmSync(gpgHome(keyId), { recursive: true, force: true });
  clearPassphrase(keyId);
}

/**
 * Makes a pool key the repo's one active signing key. The previous key stops
 * signing but stays linked (public-downloadable); once it is not active for
 * any repo anymore, its private material is dropped.
 */
export function assignRepoKey(repoId: string, keyId: string): void {
  const previous = activeRepoKey(repoId);

  db.update(schema.repoKeys).set({ active: false }).where(eq(schema.repoKeys.repoId, repoId)).run();
  db.insert(schema.repoKeys)
    .values({ repoId, keyId, active: true })
    .onConflictDoUpdate({
      target: [schema.repoKeys.repoId, schema.repoKeys.keyId],
      set: { active: true },
    })
    .run();

  if (previous && previous.id !== keyId && !isActiveAnywhere(previous.id)) {
    dropPrivateKey(previous.id);
  }
}

/** Convenience flow: import a key straight into the pool and make it active. */
export function importRepoKey(
  repoId: string,
  armoredPrivate: string,
  passphrase?: string,
  label?: string,
): ImportedKey {
  const key = importSigningKey({ armoredPrivate, passphrase, label });
  assignRepoKey(repoId, key.id);
  return key;
}

/** Changes a key's expiry both in gpg and in the database; returns what gpg recorded. */
export function setKeyExpiry(key: SigningKey, expiresAt: number | null): number | null {
  if (!existsSync(gpgHome(key.id))) {
    throw new Error(
      'the private key material is gone (the key was replaced or imported elsewhere); import the key again to change its expiry',
    );
  }
  const result = spawnSync(
    'gpg',
    [
      ...gpgArgs(key.id),
      '--batch',
      '--pinentry-mode',
      'loopback',
      ...signPassphraseArgs(key.id),
      '--quick-set-expire',
      key.fingerprint,
      expiresAt === null ? 'never' : isoExpiry(expiresAt),
    ],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
  );
  if (result.status !== 0) {
    throw new Error(`gpg --quick-set-expire failed: ${result.stderr}`);
  }
  // gpg truncates to whole days; store what it actually recorded. Fall back to
  // the requested value only if the read-back failed.
  const actual = expiresAt === null ? null : (keyExpiryFromHomedir(key.id) ?? expiresAt);
  db.update(schema.gpgKeys).set({ expiresAt: actual }).where(eq(schema.gpgKeys.id, key.id)).run();
  return actual;
}

export function storePassphrase(keyId: string, passphrase: string): void {
  const file = passphraseFile(keyId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, passphrase, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function clearPassphrase(keyId: string): void {
  rmSync(passphraseFile(keyId), { force: true });
}
