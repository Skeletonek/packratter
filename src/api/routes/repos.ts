import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { eq, inArray, like, and, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { AppError } from '../../errors.js';
import { nowSeconds } from '../../lib/time.js';
import { resolveEnv, resolveRepo } from '../../lib/repos.js';
import { assertTypeAvailable, scanToolchain } from '../../lib/toolchain.js';
import { ensureRepoEnvDir } from '../../lib/paths.js';
import { createDefaultTarget, createTarget, listTargets, toTargetRef } from '../../lib/targets.js';
import {
  assignRepoKey,
  DEFAULT_KEY_EXPIRY_SECONDS,
  dropPrivateKey,
  importRepoKey,
  generateSigningKey,
  keyExpiryStatus,
  activeRepoKey,
  repoFingerprint,
} from '../../gpg/index.js';
import { formats, type RepoType } from '../../formats/index.js';
import type { TargetRef } from '../../formats/types.js';
import { enqueueRebuild } from '../../jobs/queue.js';
import { sortPackages } from '../../lib/packageSort.js';
import { config } from '../../config.js';
import { recordAudit } from '../../lib/audit.js';
import { requireAdmin } from './auth.js';
import { repoRole, requireRepoRole, visibleRepoIds } from '../../auth/access.js';

/** Refuse destructive verbs while queued/running jobs may still write files. */
export function guardNoRunningJobs(repoId: string, subject: string): void {
  const busy = db
    .select()
    .from(schema.jobs)
    .where(
      and(eq(schema.jobs.repoId, repoId), sql`${schema.jobs.status} in ('pending', 'running')`),
    )
    .all();
  if (busy.length > 0) {
    throw new AppError(
      'REPO_BUSY',
      `cannot delete the ${subject} while its rebuild jobs are pending or running`,
      409,
    );
  }
}

const createRepoSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  type: z.enum(['pacman', 'deb', 'rpm', 'flatpak']),
  env: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  /** deb/rpm: distribution targets for the first env; default: one legacy target. */
  targets: z
    .array(
      z.object({
        preset: z.string().max(64).optional(),
        suite: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-z0-9-]+$/)
          .optional(),
        codename: z.string().max(64).optional(),
        label: z.string().max(64).optional(),
        arches: z
          .array(
            z
              .string()
              .min(1)
              .max(32)
              .regex(/^[a-z0-9_]+$/),
          )
          .max(32)
          .optional(),
      }),
    )
    .max(16)
    .optional(),
  /** pacman/flatpak: arch allowlist for the first env; null = unrestricted. */
  envArchs: z
    .array(
      z
        .string()
        .min(1)
        .max(32)
        .regex(/^[a-z0-9_]+$/),
    )
    .max(32)
    .nullable()
    .optional(),
  /** Sign with an existing pool key instead of generating one. */
  keyId: z.string().min(1).optional(),
  /** Months until a generated key expires; 0 = never. */
  keyExpiresInMonths: z.number().int().min(0).max(1200).optional(),
  /** Armored private key to sign with instead of a generated one. */
  privateKey: z.string().min(1).optional(),
  /** Passphrase of privateKey, if it has one. */
  passphrase: z.string().optional(),
});

const patchRepoSchema = z.object({
  branchMode: z.enum(['env', 'bundle']).optional(),
  allUsers: z.boolean().optional(),
});

const memberSchema = z.object({
  login: z.string().min(1).max(64),
  role: z.enum(['maintainer', 'viewer']),
});

const patchMemberSchema = z.object({
  role: z.enum(['maintainer', 'viewer']),
});

const reposRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/', async (request, reply) => {
    requireAdmin(request);
    const body = createRepoSchema.parse(request.body);
    const id = randomUUID();
    const envId = randomUUID();

    const existing = db.select().from(schema.repos).where(eq(schema.repos.name, body.name)).all();
    if (existing.length > 0) {
      throw new AppError('CONFLICT', 'repo name already exists', 409);
    }

    assertTypeAvailable(body.type, await scanToolchain());

    if (body.keyId !== undefined && body.privateKey !== undefined) {
      throw new AppError('BAD_REQUEST', 'pass either keyId or privateKey, not both', 400);
    }
    if (body.targets?.length && body.type !== 'deb' && body.type !== 'rpm') {
      throw new AppError('BAD_REQUEST', 'targets only apply to deb and rpm repositories', 400);
    }

    const envName = body.env ?? 'stable';
    db.insert(schema.repos)
      .values({ id, name: body.name, type: body.type, createdAt: nowSeconds() })
      .run();
    db.insert(schema.envs).values({ id: envId, repoId: id, name: envName }).run();
    if (body.envArchs !== undefined) {
      if (body.type !== 'pacman' && body.type !== 'flatpak') {
        db.delete(schema.repos).where(eq(schema.repos.id, id)).run();
        throw new AppError(
          'BAD_REQUEST',
          'env archs only apply to pacman and flatpak repositories',
          400,
        );
      }
      db.update(schema.envs)
        .set({ archs: body.envArchs === null ? null : [...new Set(body.envArchs)].join(',') })
        .where(eq(schema.envs.id, envId))
        .run();
    }
    ensureRepoEnvDir(id, envId);
    if (body.type === 'deb' || body.type === 'rpm') {
      try {
        if (body.targets?.length) {
          for (const target of body.targets) {
            createTarget(body.type, envId, target);
          }
        } else {
          // Preserve the pre-target behavior for plain API calls.
          createDefaultTarget(body.type, envId, envName);
        }
      } catch (err) {
        // Invalid targets must not leave a half-created repo behind.
        db.delete(schema.repos).where(eq(schema.repos.id, id)).run();
        throw err;
      }
    }
    if (body.keyId !== undefined && body.privateKey !== undefined) {
      db.delete(schema.repos).where(eq(schema.repos.id, id)).run();
      throw new AppError('BAD_REQUEST', 'pass either keyId or privateKey, not both', 400);
    }
    if (body.keyId !== undefined) {
      const key = db
        .select()
        .from(schema.gpgKeys)
        .where(eq(schema.gpgKeys.id, body.keyId))
        .all()[0];
      if (!key) {
        db.delete(schema.repos).where(eq(schema.repos.id, id)).run();
        throw new AppError('NOT_FOUND', 'key not found', 404);
      }
      assignRepoKey(id, key.id);
      recordAudit(
        request,
        'key.assign',
        { type: 'repo', id, label: body.name },
        { fingerprint: key.fingerprint },
      );
    } else if (body.privateKey !== undefined) {
      let fingerprint: string;
      try {
        fingerprint = importRepoKey(id, body.privateKey, body.passphrase, body.name).fingerprint;
      } catch (err) {
        // The repo is useless without its key: roll back the fresh rows.
        db.delete(schema.repos).where(eq(schema.repos.id, id)).run();
        throw new AppError(
          'BAD_REQUEST',
          err instanceof Error ? err.message : 'key import failed',
          400,
        );
      }
      recordAudit(request, 'key.import', { type: 'repo', id, label: body.name }, { fingerprint });
    } else {
      const months = body.keyExpiresInMonths;
      const expiresAt =
        months === undefined
          ? nowSeconds() + DEFAULT_KEY_EXPIRY_SECONDS
          : months === 0
            ? null
            : nowSeconds() + months * 30 * 86400;
      const key = generateSigningKey({ label: body.name, expiresAt });
      assignRepoKey(id, key.id);
    }

    reply.status(201);
    return {
      success: true,
      data: { id, name: body.name, type: body.type, envs: [{ id: envId, name: envName }] },
    };
  });

  fastify.get('/', async (request) => {
    const allowed = visibleRepoIds(request.user!);
    const rows =
      allowed === null
        ? db.select().from(schema.repos).all()
        : allowed.length === 0
          ? []
          : db.select().from(schema.repos).where(inArray(schema.repos.id, allowed)).all();
    const envs = db.select().from(schema.envs).all();
    const counts = db
      .select({ envId: schema.packages.envId, count: sql<number>`count(*)` })
      .from(schema.packages)
      .groupBy(schema.packages.envId)
      .all();
    const envIdsByRepo = new Map<string, { id: string; name: string }[]>();
    for (const env of envs) {
      const list = envIdsByRepo.get(env.repoId) ?? [];
      list.push({ id: env.id, name: env.name });
      envIdsByRepo.set(env.repoId, list);
    }
    const countByEnvId = new Map(counts.map((c) => [c.envId, c.count]));

    return {
      success: true,
      data: rows.map((row) => {
        const envList = envIdsByRepo.get(row.id) ?? [];
        return {
          ...row,
          createdAt: row.createdAt * 1000,
          envs: envList,
          packageCount: envList.reduce((sum, env) => sum + (countByEnvId.get(env.id) ?? 0), 0),
        };
      }),
    };
  });

  fastify.delete('/:repo', async (request) => {
    requireAdmin(request);
    const { repo } = request.params as { repo: string };
    const repoRow = resolveRepo(repo);
    guardNoRunningJobs(repoRow.id, 'repository');

    // Packratter-generated keys vanish with their last repo; imported ones
    // are the user's own material and stay in the pool.
    const linkedKeys = db
      .select({ keyId: schema.gpgKeys.id, source: schema.gpgKeys.source })
      .from(schema.repoKeys)
      .innerJoin(schema.gpgKeys, eq(schema.repoKeys.keyId, schema.gpgKeys.id))
      .where(eq(schema.repoKeys.repoId, repoRow.id))
      .all();

    // DB first (cascades envs/packages, nulls job refs); disk cleanup after.
    db.delete(schema.repos).where(eq(schema.repos.id, repoRow.id)).run();

    const envDir = join(config.DATA_DIR, 'repos', repoRow.id);
    rmSync(envDir, { recursive: true, force: true });
    for (const key of linkedKeys) {
      const stillLinked =
        db
          .select({ repoId: schema.repoKeys.repoId })
          .from(schema.repoKeys)
          .where(eq(schema.repoKeys.keyId, key.keyId))
          .all().length > 0;
      if (!stillLinked && key.source === 'generated') {
        dropPrivateKey(key.keyId);
        db.delete(schema.gpgKeys).where(eq(schema.gpgKeys.id, key.keyId)).run();
      }
    }

    recordAudit(request, 'repo.delete', { type: 'repo', id: repoRow.id, label: repoRow.name });
    return { success: true };
  });

  const importKeySchema = z.object({
    privateKey: z.string().min(1),
    passphrase: z.string().optional(),
    label: z.string().max(64).optional(),
  });

  const generateKeySchema = z.object({
    label: z.string().max(64).optional(),
    /** Months until expiry; 0 = never expires. */
    expiresInMonths: z.number().int().min(0).max(1200).optional(),
  });

  const rotateKeySchema = z.union([
    // assign an existing pool key
    z.object({ keyId: z.string().min(1) }),
    // generate a fresh one and make it active
    z.object({ generate: generateKeySchema }),
    // import a new one (pre-pool shape, kept for API compatibility)
    importKeySchema,
  ]);

  // Replacement is rotation: metadata is re-signed, so clients pinned to the
  // old key must switch. The old public key stays downloadable by fingerprint.
  fastify.post('/:repo/key', async (request) => {
    requireAdmin(request);
    const { repo } = request.params as { repo: string };
    const body = rotateKeySchema.parse(request.body);
    const repoRow = resolveRepo(repo);
    guardNoRunningJobs(repoRow.id, 'repository');

    let fingerprint: string;
    let method: 'pool' | 'generate' | 'import';
    if ('keyId' in body) {
      const key = db
        .select()
        .from(schema.gpgKeys)
        .where(eq(schema.gpgKeys.id, body.keyId))
        .all()[0];
      if (!key) throw new AppError('NOT_FOUND', 'key not found', 404);
      assignRepoKey(repoRow.id, key.id);
      fingerprint = key.fingerprint;
      method = 'pool';
      recordAudit(
        request,
        'key.assign',
        { type: 'repo', id: repoRow.id, label: repoRow.name },
        {
          fingerprint,
        },
      );
    } else if ('generate' in body) {
      const months = body.generate.expiresInMonths;
      const expiresAt =
        months === undefined
          ? nowSeconds() + DEFAULT_KEY_EXPIRY_SECONDS
          : months === 0
            ? null
            : nowSeconds() + months * 30 * 86400;
      const key = generateSigningKey({ label: body.generate.label, expiresAt });
      assignRepoKey(repoRow.id, key.id);
      fingerprint = key.fingerprint;
      method = 'generate';
      recordAudit(
        request,
        'key.generate',
        { type: 'repo', id: repoRow.id, label: repoRow.name },
        {
          fingerprint,
          expiresAt,
        },
      );
    } else {
      try {
        fingerprint = importRepoKey(
          repoRow.id,
          body.privateKey,
          body.passphrase,
          body.label ?? repoRow.name,
        ).fingerprint;
      } catch (err) {
        throw new AppError(
          'BAD_REQUEST',
          err instanceof Error ? err.message : 'key import failed',
          400,
        );
      }
      method = 'import';
      recordAudit(
        request,
        'key.import',
        { type: 'repo', id: repoRow.id, label: repoRow.name },
        {
          fingerprint,
        },
      );
    }

    // Re-sign all environments with the new key.
    const envs = db.select().from(schema.envs).where(eq(schema.envs.repoId, repoRow.id)).all();
    const jobIds: string[] = [];
    for (const env of envs) {
      jobIds.push(await enqueueRebuild(repoRow.id, env.id));
    }

    recordAudit(
      request,
      'key.rotate',
      { type: 'repo', id: repoRow.id, label: repoRow.name },
      { fingerprint, method },
    );
    return { success: true, data: { fingerprint, jobIds } };
  });

  fastify.get('/:repo', async (request) => {
    const { repo } = request.params as { repo: string };
    const row = resolveRepo(repo);
    requireRepoRole(request.user!, row.id, 'viewer');
    const envs = db.select().from(schema.envs).where(eq(schema.envs.repoId, row.id)).all();
    const key = activeRepoKey(row.id);
    return {
      success: true,
      data: {
        ...row,
        createdAt: row.createdAt * 1000,
        envs: envs.map((env) => ({
          ...env,
          targets: listTargets(env.id).map(toTargetRef),
        })),
        // expiry status lets the UI warn before signing breaks
        activeKey: key
          ? {
              fingerprint: key.fingerprint,
              label: key.label,
              expiresAt: key.expiresAt,
              status: keyExpiryStatus(key.expiresAt),
            }
          : null,
        // the caller's effective role decides which settings the UI shows
        yourRole: repoRole(request.user!, row.id),
      },
    };
  });

  fastify.patch('/:repo', async (request) => {
    requireAdmin(request);
    const { repo } = request.params as { repo: string };
    const body = patchRepoSchema.parse(request.body);
    const row = resolveRepo(repo);

    const patch: Partial<typeof schema.repos.$inferInsert> = {};
    if (body.branchMode !== undefined) {
      if (row.type !== 'flatpak') {
        throw new AppError(
          'BAD_REQUEST',
          'branch naming only applies to flatpak repositories',
          400,
        );
      }
      patch.branchMode = body.branchMode;
    }
    if (body.allUsers !== undefined) {
      patch.allUsers = body.allUsers;
    }
    if (Object.keys(patch).length === 0) {
      throw new AppError('BAD_REQUEST', 'nothing to update', 400);
    }
    db.update(schema.repos).set(patch).where(eq(schema.repos.id, row.id)).run();
    recordAudit(request, 'repo.update', { type: 'repo', id: row.id, label: row.name }, patch);
    return {
      success: true,
      data: {
        ...(body.branchMode !== undefined ? { branchMode: body.branchMode } : {}),
        ...(body.allUsers !== undefined ? { allUsers: body.allUsers } : {}),
      },
    };
  });

  fastify.get('/:repo/:env/packages', async (request) => {
    const { repo, env } = request.params as { repo: string; env: string };
    const repoRow = resolveRepo(repo);
    requireRepoRole(request.user!, repoRow.id, 'viewer');
    const envRow = resolveEnv(repoRow.id, env);

    const { q, page = '1' } = request.query as { q?: string; page?: string };
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = 50;

    let query = db.select().from(schema.packages).where(eq(schema.packages.envId, envRow.id));
    if (q) {
      query = db
        .select()
        .from(schema.packages)
        .where(and(eq(schema.packages.envId, envRow.id), like(schema.packages.filename, `%${q}%`)));
    }
    const all = query.all();
    const total = all.length;
    const sorted = sortPackages(all, repoRow.type as RepoType);
    const data = sorted.slice((pageNum - 1) * pageSize, pageNum * pageSize);
    const suites = new Map(listTargets(envRow.id).map((t) => [t.id, t.suite] as const));

    return {
      success: true,
      data: data.map((pkg) => ({
        ...pkg,
        targetSuite: pkg.targetId ? (suites.get(pkg.targetId) ?? null) : null,
      })),
      pagination: { page: pageNum, pageSize, total },
    };
  });

  fastify.get('/:repo/:env/setup-snippet', async (request) => {
    const { repo, env } = request.params as { repo: string; env: string };
    const row = resolveRepo(repo);
    requireRepoRole(request.user!, row.id, 'viewer');
    const envRow = resolveEnv(row.id, env);
    const { target: targetParam } = request.query as { target?: string };
    const type = row.type as RepoType;

    // deb/rpm: the snippet pins one distribution target.
    let target: TargetRef | null = null;
    if (type === 'deb' || type === 'rpm') {
      const targets = listTargets(envRow.id).map(toTargetRef);
      if (targets.length === 0) {
        throw new AppError(
          'NOT_FOUND',
          'this environment has no distribution targets; add one first',
          404,
        );
      }
      target = targetParam ? (targets.find((t) => t.suite === targetParam) ?? null) : targets[0];
      if (!target) throw new AppError('NOT_FOUND', `target "${targetParam}" not found`, 404);
    }

    const fingerprint = repoFingerprint(row.id);
    if (!fingerprint) throw new AppError('NOT_FOUND', 'repo has no signing key', 404);
    const baseUrl = config.BASE_URL || `http://localhost:${config.PORT}`;
    const snippet = formats[type].setupSnippet(row.name, baseUrl, env, fingerprint, target);
    return {
      success: true,
      data: snippet,
    };
  });

  fastify.get('/:repo/members', async (request) => {
    requireAdmin(request);
    const { repo } = request.params as { repo: string };
    const row = resolveRepo(repo);
    return { success: true, data: listMembers(row.id) };
  });

  fastify.post('/:repo/members', async (request, reply) => {
    requireAdmin(request);
    const { repo } = request.params as { repo: string };
    const body = memberSchema.parse(request.body);
    const row = resolveRepo(repo);
    const user = userByLogin(body.login);
    const existing = memberRow(row.id, user.id);
    if (existing) {
      throw new AppError('CONFLICT', 'user already has access to this repository', 409);
    }
    db.insert(schema.repoMembers)
      .values({ repoId: row.id, userId: user.id, role: body.role })
      .run();
    recordAudit(
      request,
      'repo.member_add',
      { type: 'repo', id: row.id, label: row.name },
      { login: user.login, role: body.role },
    );
    reply.status(201);
    return { success: true, data: { login: user.login, role: body.role } };
  });

  fastify.patch('/:repo/members/:login', async (request) => {
    requireAdmin(request);
    const { repo, login } = request.params as { repo: string; login: string };
    const body = patchMemberSchema.parse(request.body);
    const row = resolveRepo(repo);
    const user = userByLogin(login);
    if (!memberRow(row.id, user.id)) {
      throw new AppError('NOT_FOUND', 'member not found', 404);
    }
    db.update(schema.repoMembers)
      .set({ role: body.role })
      .where(and(eq(schema.repoMembers.repoId, row.id), eq(schema.repoMembers.userId, user.id)))
      .run();
    recordAudit(
      request,
      'repo.member_update',
      { type: 'repo', id: row.id, label: row.name },
      { login: user.login, role: body.role },
    );
    return { success: true, data: { login: user.login, role: body.role } };
  });

  fastify.delete('/:repo/members/:login', async (request) => {
    requireAdmin(request);
    const { repo, login } = request.params as { repo: string; login: string };
    const row = resolveRepo(repo);
    const user = userByLogin(login);
    if (!memberRow(row.id, user.id)) {
      throw new AppError('NOT_FOUND', 'member not found', 404);
    }
    db.delete(schema.repoMembers)
      .where(and(eq(schema.repoMembers.repoId, row.id), eq(schema.repoMembers.userId, user.id)))
      .run();
    recordAudit(
      request,
      'repo.member_remove',
      { type: 'repo', id: row.id, label: row.name },
      { login: user.login },
    );
    return { success: true };
  });
};

function userByLogin(login: string) {
  const user = db.select().from(schema.users).where(eq(schema.users.login, login)).all()[0];
  if (!user) throw new AppError('NOT_FOUND', 'user not found', 404);
  return user;
}

function memberRow(repoId: string, userId: string) {
  return db
    .select()
    .from(schema.repoMembers)
    .where(and(eq(schema.repoMembers.repoId, repoId), eq(schema.repoMembers.userId, userId)))
    .all()[0];
}

function listMembers(repoId: string) {
  const rows = db
    .select()
    .from(schema.repoMembers)
    .where(eq(schema.repoMembers.repoId, repoId))
    .all();
  const users = new Map(
    db
      .select()
      .from(schema.users)
      .all()
      .map((u) => [u.id, u]),
  );
  return rows.map((row) => ({
    login: users.get(row.userId)?.login ?? '?',
    displayName: users.get(row.userId)?.displayName ?? null,
    role: row.role,
  }));
}

export default reposRoutes;
