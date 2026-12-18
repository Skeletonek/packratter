import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { safeFilename } from './filename.js';
import { repoEnvDir } from './paths.js';
import { gpgHome, passphraseFile } from '../gpg/index.js';

/**
 * 0017 backfill: existing deb repos stored pool files at pool/<arch>/; the
 * target layout is pool/<suite>/<arch>/. Moves each env's legacy arch dirs
 * into its legacy target's suite dir. SQL cannot move files, so this runs at
 * boot after applyMigrations(). Idempotent: only directories that directly
 * contain .deb files and are not themselves suite dirs are moved, so an
 * interrupted boot can simply run it again.
 */
export function migrateDebPools(): void {
  const repos = db.select().from(schema.repos).where(eq(schema.repos.type, 'deb')).all();
  for (const repo of repos) {
    const envs = db.select().from(schema.envs).where(eq(schema.envs.repoId, repo.id)).all();
    for (const env of envs) {
      const targets = db
        .select()
        .from(schema.envTargets)
        .where(eq(schema.envTargets.envId, env.id))
        .all();
      if (targets.length === 0) continue;

      // The backfill creates exactly one target whose suite is the env name;
      // fall back to any non-empty suite just in case.
      const target = targets.find((t) => t.suite === env.name) ?? targets.find((t) => t.suite);
      if (!target) continue;

      const poolRoot = join(repoEnvDir(repo.id, env.id), 'deb', 'pool');
      if (!existsSync(poolRoot)) continue;
      const suiteNames = new Set(targets.map((t) => safeFilename(t.suite)));

      for (const entry of readdirSync(poolRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || suiteNames.has(entry.name)) continue;
        const hasDebs = readdirSync(join(poolRoot, entry.name)).some((f) => f.endsWith('.deb'));
        if (!hasDebs) continue;
        const suiteDir = join(poolRoot, safeFilename(target.suite));
        mkdirSync(suiteDir, { recursive: true });
        renameSync(join(poolRoot, entry.name), join(suiteDir, entry.name));
      }
    }
  }
}

/**
 * Boot repair: served deb indexes must only reference files that exist. The
 * 0017 pool move left upgraded instances 404ing — the files moved but the
 * Packages files kept pointing at the old pool paths, and no rebuild runs
 * unless a package changes. Returns envs whose indexes reference missing
 * files so boot can rebuild them. A successful rebuild always clears the
 * condition: apt-ftparchive rewrites the index from the pool on disk.
 */
export function findStaleDebIndexes(): Array<{ repoId: string; envId: string }> {
  const stale: Array<{ repoId: string; envId: string }> = [];
  const repos = db.select().from(schema.repos).where(eq(schema.repos.type, 'deb')).all();
  for (const repo of repos) {
    const envs = db.select().from(schema.envs).where(eq(schema.envs.repoId, repo.id)).all();
    for (const env of envs) {
      const debRoot = join(repoEnvDir(repo.id, env.id), 'deb');
      const distsRoot = join(debRoot, 'dists');
      if (!existsSync(distsRoot)) continue;

      // Filename values are relative to the deb root — exactly how
      // apt-ftparchive emitted them and how /r/<repo>/<env>/deb maps to disk.
      let broken = false;
      const stack: string[] = [distsRoot];
      while (stack.length > 0 && !broken) {
        const dir = stack.pop()!;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
            continue;
          }
          if (entry.name !== 'Packages') continue;
          for (const line of readFileSync(full, 'utf8').split('\n')) {
            if (!line.startsWith('Filename: ')) continue;
            if (!existsSync(join(debRoot, line.slice('Filename: '.length)))) {
              broken = true;
              break;
            }
          }
          if (broken) break;
        }
      }
      if (broken) stale.push({ repoId: repo.id, envId: env.id });
    }
  }
  return stale;
}

/**
 * 0018 backfill: signing material lived in per-repo homedirs
 * (keys/gnupg/<repoId>) with per-repo passphrase files; the pool keeps one
 * homedir per key (keys/gnupg/<keyId>). Moves the active key of every repo
 * into its per-key homedir and backfills expires_at for keys imported before
 * expiry was tracked. Idempotent: a key whose homedir already exists is only
 * checked for an expiry backfill.
 */
export function migrateGpgHomes(): void {
  const links = db
    .select({
      repoId: schema.repoKeys.repoId,
      keyId: schema.gpgKeys.id,
      fingerprint: schema.gpgKeys.fingerprint,
      expiresAt: schema.gpgKeys.expiresAt,
      active: schema.repoKeys.active,
    })
    .from(schema.repoKeys)
    .innerJoin(schema.gpgKeys, eq(schema.repoKeys.keyId, schema.gpgKeys.id))
    .where(eq(schema.repoKeys.active, true))
    .all();

  for (const link of links) {
    const newHome = gpgHome(link.keyId);
    const oldHome = gpgHome(link.repoId);

    if (!existsSync(newHome)) {
      if (!existsSync(oldHome)) continue;
      mkdirSync(newHome, { recursive: true, mode: 0o700 });
      let armored: string;
      try {
        armored = exportSecret(oldHome);
      } catch {
        // No usable material in the old homedir (or gpg refused): leave the
        // key public-only instead of failing the boot.
        rmSync(newHome, { recursive: true, force: true });
        continue;
      }
      const imp = spawnSync('gpg', ['--homedir', newHome, '--batch', '--import'], {
        input: armored,
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
        maxBuffer: 16 * 1024 * 1024,
      });
      if (imp.status !== 0 || !armored.trim()) {
        // Never leave a half-written homedir behind: the old one still works.
        rmSync(newHome, { recursive: true, force: true });
        continue;
      }
      const oldPass = passphraseFile(link.repoId);
      if (existsSync(oldPass)) {
        renameSync(oldPass, passphraseFile(link.keyId));
      }
    }

    if (existsSync(oldHome) && existsSync(newHome)) {
      rmSync(oldHome, { recursive: true, force: true });
    }

    // Pre-0018 imported keys may carry an expiry gpg knows but the row does not.
    if (link.expiresAt === null && existsSync(newHome)) {
      const list = spawnSync(
        'gpg',
        ['--homedir', newHome, '--with-colons', '--list-keys', link.fingerprint],
        { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
      );
      const pub = list.stdout.split('\n').find((line) => line.startsWith('pub:'));
      const expiry = pub ? (pub.split(':')[6] ?? '') : '';
      if (expiry) {
        db.update(schema.gpgKeys)
          .set({ expiresAt: Number(expiry) })
          .where(eq(schema.gpgKeys.id, link.keyId))
          .run();
      }
    }
  }
}

/**
 * 0.9.x repair: the keys page sent epoch milliseconds and PATCH /settings/keys
 * stored them raw, so edited keys expire around year 59000. Values that only
 * make sense as milliseconds are divided back down. Idempotent: anything
 * below the sentinel is a plausible epoch second and is left alone.
 */
export function migrateKeyExpiryUnits(): void {
  const MS_SENTINEL = 10_000_000_000;
  const rows = db
    .select({ id: schema.gpgKeys.id, expiresAt: schema.gpgKeys.expiresAt })
    .from(schema.gpgKeys)
    .all();
  for (const row of rows) {
    if (row.expiresAt === null || row.expiresAt < MS_SENTINEL) continue;
    db.update(schema.gpgKeys)
      .set({ expiresAt: Math.floor(row.expiresAt / 1000) })
      .where(eq(schema.gpgKeys.id, row.id))
      .run();
  }
}

/**
 * Expiry repair: gpg is authoritative for when a key expires, but editing
 * bugs have left rows disagreeing with their keyring. Re-reads the recorded
 * expiry from every key's homedir and rewrites the row when it differs.
 * Idempotent: a row already matching gpg is left alone; keys whose private
 * material is gone have no homedir and are skipped.
 */
export function refreshKeyExpiries(): void {
  const rows = db
    .select({ id: schema.gpgKeys.id, expiresAt: schema.gpgKeys.expiresAt })
    .from(schema.gpgKeys)
    .all();
  for (const row of rows) {
    const home = gpgHome(row.id);
    if (!existsSync(home)) continue;
    const list = spawnSync('gpg', ['--homedir', home, '--with-colons', '--list-keys'], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (list.status !== 0) continue;
    const line = list.stdout.split('\n').find((l) => l.startsWith('pub:'));
    if (!line) continue;
    const expiry = line.split(':')[6] ?? '';
    // Same unit the column stores: epoch seconds, '' = never.
    const actual = expiry ? Number(expiry) || null : null;
    if (actual !== row.expiresAt) {
      db.update(schema.gpgKeys)
        .set({ expiresAt: actual })
        .where(eq(schema.gpgKeys.id, row.id))
        .run();
    }
  }
}

function exportSecret(home: string): string {
  const exp = spawnSync('gpg', ['--homedir', home, '--batch', '--armor', '--export-secret-keys'], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (exp.status !== 0) {
    throw new Error(`gpg --export-secret-keys failed: ${exp.stderr}`);
  }
  return exp.stdout;
}
