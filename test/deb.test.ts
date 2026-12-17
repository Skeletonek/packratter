import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';

import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { generateToken } from '../src/auth/tokens.js';
import { applyMigrations, db } from '../src/db/index.js';
import * as schema from '../src/db/schema.js';
import { buildServer } from '../src/server.js';
import * as deb from '../src/formats/deb.js';
import { migrateDebPools, findStaleDebIndexes } from '../src/lib/dataMigrations.js';
import { repoEnvDir } from '../src/lib/paths.js';
import { enqueueRebuild } from '../src/jobs/queue.js';
import { buildDebPackage, waitForJob } from './helpers.js';

let token = '';
let server: FastifyInstance;
let repoName = '';

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function commandExists(cmd: string): boolean {
  return !spawnSync(cmd, ['--version'], { encoding: 'utf8' }).error;
}

beforeAll(async () => {
  applyMigrations();
  await bootstrapAdmin();
  const admin = db.select().from(schema.users).where(eq(schema.users.login, 'admin')).all()[0];
  if (!admin) throw new Error('admin user missing');

  const { token: generated, prefix, hash } = await generateToken();
  db.insert(schema.tokens)
    .values({
      id: randomUUID(),
      userId: admin.id,
      prefix,
      hash,
      scopes: 'admin',
      createdAt: Math.floor(Date.now() / 1000),
    })
    .run();
  token = generated;

  server = buildServer();
});

describe('deb format', () => {
  it('marks pool files immutable and dists metadata no-cache', () => {
    expect(deb.serveHeaders('/data/repos/x/y/deb/pool/amd64/a.deb')).toEqual({
      'cache-control': 'max-age=31536000, immutable',
    });
    expect(deb.serveHeaders('/data/repos/x/y/deb/dists/stable/InRelease')).toEqual({
      'cache-control': 'no-cache',
    });
  });

  it('produces a setup snippet with a signed-by keyring and sources.list entry', () => {
    const snippet = deb.setupSnippet('myrepo', 'http://localhost:5000', 'stable', 'fpr');
    expect(snippet).toContain('sudo curl -fsSL -o /usr/share/keyrings/myrepo.gpg');
    expect(snippet).toContain('signed-by=/usr/share/keyrings/myrepo.gpg');
    expect(snippet).toContain(
      'deb [signed-by=/usr/share/keyrings/myrepo.gpg] http://localhost:5000/r/myrepo/stable/deb stable main',
    );
    expect(snippet).toContain('/etc/apt/sources.list.d/myrepo.list');
    expect(snippet).toContain('apt-get update');
    expect(snippet).not.toContain('apt-get install');
    // the hang-prone pipe into sudo gpg --dearmor is gone
    expect(snippet).not.toContain('gpg --dearmor');
  });

  it('pins the target suite in the snippet', () => {
    const snippet = deb.setupSnippet('myrepo', 'http://localhost:5000', 'stable', 'fpr', {
      id: 'target-id',
      suite: 'noble',
      codename: 'noble',
      label: 'Ubuntu 24.04 (noble)',
      arches: ['amd64'],
    });
    expect(snippet).toContain(
      'deb [signed-by=/usr/share/keyrings/myrepo.gpg] http://localhost:5000/r/myrepo/stable/deb noble main',
    );
  });

  it('rejects garbage without touching dpkg-deb', () => {
    const tmp = join(tmpdir(), `packrat-deb-garbage-${randomUUID()}.deb`);
    writeFileSync(tmp, 'not a debian package');
    try {
      expect(deb.validate(tmp)).toEqual({ ok: false, error: 'not a valid Debian package' });
    } finally {
      rmSync(tmp, { force: true });
    }
  });
});

describe.skipIf(
  process.env.RUN_FULL_TESTS !== '1' ||
    !commandExists('dpkg-deb') ||
    !commandExists('apt-ftparchive'),
)('Deb repos', () => {
  it('creates a deb repo with the implicit stable env', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/repos',
      headers: auth(),
      payload: { name: 'deb-test-repo', type: 'deb' },
    });

    expect(res.statusCode).toBe(201);
    const json = res.json();
    expect(json.success).toBe(true);
    expect(json.data.type).toBe('deb');
    expect(json.data.envs).toEqual([expect.objectContaining({ name: 'stable' })]);
    repoName = json.data.name;
  });

  it('rejects an invalid package with VALIDATION_ERROR', async () => {
    const res = await server.inject({
      method: 'PUT',
      url: `/api/v1/repos/${repoName}/stable/packages`,
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      payload: Buffer.from('not a debian package'),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error?.code).toBe('VALIDATION_ERROR');
  });

  it('uploads a real package, rebuilds, and serves dists/pool files', async () => {
    const uploadRes = await server.inject({
      method: 'PUT',
      url: `/api/v1/repos/${repoName}/stable/packages`,
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      payload: buildDebPackage(),
    });

    expect(uploadRes.statusCode).toBe(202);
    const jobId = uploadRes.json().data.jobId;
    expect(typeof jobId).toBe('string');

    let job: { status: string; log: string } | null = null;
    for (let i = 0; i < 60; i++) {
      const res = await server.inject({
        method: 'GET',
        url: `/api/v1/jobs/${jobId}`,
        headers: auth(),
      });
      job = res.json().data;
      if (job?.status === 'done' || job?.status === 'error') break;
      await new Promise((r) => setTimeout(r, 250));
    }

    expect(job?.status).toBe('done');

    const inRelease = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/dists/stable/InRelease`,
    });
    expect(inRelease.statusCode).toBe(200);
    expect(inRelease.body).toContain('-----BEGIN PGP SIGNED MESSAGE-----');

    const releaseGpg = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/dists/stable/Release.gpg`,
    });
    expect(releaseGpg.statusCode).toBe(200);

    const packages = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/dists/stable/main/binary-amd64/Packages`,
    });
    expect(packages.statusCode).toBe(200);
    expect(packages.body).toContain('Filename: pool/stable/amd64/package-test_0.12.0-1_amd64.deb');

    const pkgRes = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/pool/stable/amd64/package-test_0.12.0-1_amd64.deb`,
    });
    expect(pkgRes.statusCode).toBe(200);
  });

  it('adds a distro target, serves its suite, and enforces the arch allowlist', async () => {
    const addTarget = await server.inject({
      method: 'POST',
      url: `/api/v1/repos/${repoName}/envs/stable/targets`,
      headers: auth(),
      payload: { preset: 'ubuntu-24.04' },
    });
    expect(addTarget.statusCode).toBe(201);
    expect(addTarget.json().data.suite).toBe('noble');

    const res = await server.inject({
      method: 'PUT',
      url: `/api/v1/repos/${repoName}/stable/packages?target=noble`,
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      payload: buildDebPackage('package-noble', '0.12.0-1'),
    });
    expect(res.statusCode).toBe(202);
    const job = await waitForJob(server, auth(), res.json().data.jobId);
    expect(job.status).toBe('done');

    const release = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/dists/noble/Release`,
    });
    expect(release.statusCode).toBe(200);
    expect(release.body).toContain('Suite: noble');
    expect(release.body).toContain('Codename: noble');

    // the preset allowlist is amd64 + all; an i386 package is rejected
    const rejected = await server.inject({
      method: 'PUT',
      url: `/api/v1/repos/${repoName}/stable/packages?target=noble`,
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      payload: buildDebPackage('package-i386', '0.12.0-1', 'i386'),
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error?.code).toBe('ARCH_NOT_ALLOWED');
  });

  it('promotes packages between envs byte-identically', async () => {
    const envRes = await server.inject({
      method: 'POST',
      url: `/api/v1/repos/${repoName}/envs`,
      headers: auth(),
      payload: { name: 'testing' },
    });
    expect(envRes.statusCode).toBe(201);

    // the new env needs a target before packages can land in it
    const targetRes = await server.inject({
      method: 'POST',
      url: `/api/v1/repos/${repoName}/envs/testing/targets`,
      headers: auth(),
      payload: { suite: 'stable', codename: 'stable', label: 'stable' },
    });
    expect(targetRes.statusCode).toBe(201);

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/repos/${repoName}/promote`,
      headers: auth(),
      payload: { from: 'stable', to: 'testing' },
    });
    expect(res.statusCode).toBe(202);
    // package-test maps onto the same 'stable' suite; package-noble has no
    // matching suite in testing and is skipped.
    expect(res.json().data).toEqual({ jobId: expect.any(String), promoted: 1, skipped: 1 });
    const job = await waitForJob(server, auth(), res.json().data.jobId);
    expect(job.status).toBe('done');

    const stablePkg = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/pool/stable/amd64/package-test_0.12.0-1_amd64.deb`,
    });
    const testingPkg = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/testing/deb/pool/stable/amd64/package-test_0.12.0-1_amd64.deb`,
    });
    expect(stablePkg.statusCode).toBe(200);
    expect(testingPkg.statusCode).toBe(200);
    expect(testingPkg.rawPayload.equals(stablePkg.rawPayload)).toBe(true);

    const index = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/testing/deb/dists/stable/main/binary-amd64/Packages`,
    });
    expect(index.statusCode).toBe(200);
    expect(index.body).toContain('Filename: pool/stable/amd64/package-test_0.12.0-1_amd64.deb');
  });

  it('detects stale indexes after the legacy pool/<arch> migration and heals them', async () => {
    // Healthy so far: every served Filename resolves.
    expect(findStaleDebIndexes()).toEqual([]);

    // Rewind the pool to the pre-0.9 layout, as an upgraded instance has
    // it, then run the boot backfill: files move, the index goes stale.
    const repoRow = db.select().from(schema.repos).where(eq(schema.repos.name, repoName)).all()[0];
    const envRow = db
      .select()
      .from(schema.envs)
      .where(and(eq(schema.envs.repoId, repoRow.id), eq(schema.envs.name, 'stable')))
      .all()[0];
    const debRoot = join(repoEnvDir(repoRow.id, envRow.id), 'deb');
    const file = 'package-test_0.12.0-1_amd64.deb';
    mkdirSync(join(debRoot, 'pool', 'amd64'), { recursive: true });
    renameSync(
      join(debRoot, 'pool', 'stable', 'amd64', file),
      join(debRoot, 'pool', 'amd64', file),
    );
    rmSync(join(debRoot, 'pool', 'stable'), { recursive: true, force: true });
    // The pre-0.9 index referenced the deb at pool/<arch>/.
    const packagesPath = join(debRoot, 'dists', 'stable', 'main', 'binary-amd64', 'Packages');
    writeFileSync(
      packagesPath,
      readFileSync(packagesPath, 'utf8').replaceAll('pool/stable/amd64/', 'pool/amd64/'),
    );

    // Boot: the backfill moves files to pool/<suite>/<arch>/, but the index
    // still points at the old location — the state upgraded instances had.
    migrateDebPools();

    const stale = findStaleDebIndexes();
    expect(stale).toEqual([{ repoId: repoRow.id, envId: envRow.id }]);

    // Boot wiring: each stale env gets a rebuild, which repoints the index
    // at the moved files instead of leaving clients with 404s.
    const jobId = await enqueueRebuild(repoRow.id, envRow.id);
    const job = await waitForJob(server, auth(), jobId);
    expect(job.status).toBe('done');
    expect(findStaleDebIndexes()).toEqual([]);

    const packages = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/dists/stable/main/binary-amd64/Packages`,
    });
    expect(packages.statusCode).toBe(200);
    expect(packages.body).toContain('Filename: pool/stable/amd64/package-test_0.12.0-1_amd64.deb');

    const pkgRes = await server.inject({
      method: 'GET',
      url: `/r/${repoName}/stable/deb/pool/stable/amd64/package-test_0.12.0-1_amd64.deb`,
    });
    expect(pkgRes.statusCode).toBe(200);
  });
});
