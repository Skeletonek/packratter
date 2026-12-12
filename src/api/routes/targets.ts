import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { AppError } from '../../errors.js';
import { resolveEnv, resolveRepo } from '../../lib/repos.js';
import {
  createTarget,
  formatArchesInput,
  listTargets,
  resolveSuite,
  targetById,
} from '../../lib/targets.js';
import { guardNoRunningJobs } from './repos.js';
import { requireRepoRole } from '../../auth/access.js';
import { recordAudit } from '../../lib/audit.js';
import { enqueueRebuild } from '../../jobs/queue.js';
import type { RepoType } from '../../formats/index.js';

const createTargetSchema = z.object({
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
});

const patchTargetSchema = z.object({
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
});

const targetsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/:repo/envs/:env/targets', async (request, reply) => {
    const { repo, env } = request.params as { repo: string; env: string };
    const body = createTargetSchema.parse(request.body);
    const repoRow = resolveRepo(repo);
    requireRepoRole(request.user!, repoRow.id, 'maintainer');
    const envRow = resolveEnv(repoRow.id, env);

    const target = createTarget(repoRow.type as RepoType, envRow.id, body);

    recordAudit(
      request,
      'target.create',
      { type: 'env', id: envRow.id, label: `${repoRow.name}/${envRow.name}/${target.suite}` },
      { label: target.label, arches: target.arches },
    );
    reply.status(201);
    return { success: true, data: target };
  });

  // Convenience: add the same target to every environment of the repo (envs
  // that already have the suite are skipped).
  fastify.post('/:repo/targets', async (request, reply) => {
    const { repo } = request.params as { repo: string };
    const body = createTargetSchema.parse(request.body);
    const repoRow = resolveRepo(repo);
    requireRepoRole(request.user!, repoRow.id, 'maintainer');
    const type = repoRow.type as RepoType;

    const suite = resolveSuite(type, body);
    const envs = db.select().from(schema.envs).where(eq(schema.envs.repoId, repoRow.id)).all();
    let created = 0;
    let skipped = 0;
    for (const env of envs) {
      if (listTargets(env.id).some((t) => t.suite === suite)) {
        skipped += 1;
        continue;
      }
      createTarget(type, env.id, body);
      created += 1;
    }

    recordAudit(
      request,
      'target.create_all',
      { type: 'repo', id: repoRow.id, label: repoRow.name },
      { suite, envs: created },
    );
    reply.status(201);
    return { success: true, data: { created, skipped } };
  });

  fastify.patch('/:repo/envs/:env/targets/:id', async (request) => {
    const { repo, env, id } = request.params as { repo: string; env: string; id: string };
    const body = patchTargetSchema.parse(request.body);
    const repoRow = resolveRepo(repo);
    requireRepoRole(request.user!, repoRow.id, 'maintainer');
    const envRow = resolveEnv(repoRow.id, env);
    const target = targetById(envRow.id, id);
    if (!target) throw new AppError('NOT_FOUND', 'target not found', 404);

    const patch: Partial<typeof schema.envTargets.$inferInsert> = {};
    if (body.label !== undefined) patch.label = body.label;
    if (body.codename !== undefined) patch.codename = body.codename;
    if (body.arches !== undefined) patch.arches = formatArchesInput(body.arches);
    if (Object.keys(patch).length === 0) {
      throw new AppError('BAD_REQUEST', 'nothing to update', 400);
    }
    db.update(schema.envTargets)
      .set(patch)
      .where(and(eq(schema.envTargets.envId, envRow.id), eq(schema.envTargets.id, id)))
      .run();

    recordAudit(
      request,
      'target.update',
      { type: 'env', id: envRow.id, label: `${repoRow.name}/${envRow.name}/${target.suite}` },
      patch,
    );
    return { success: true, data: targetById(envRow.id, id) };
  });

  fastify.delete('/:repo/envs/:env/targets/:id', async (request) => {
    const { repo, env, id } = request.params as { repo: string; env: string; id: string };
    const repoRow = resolveRepo(repo);
    requireRepoRole(request.user!, repoRow.id, 'maintainer');
    const envRow = resolveEnv(repoRow.id, env);
    const target = targetById(envRow.id, id);
    if (!target) throw new AppError('NOT_FOUND', 'target not found', 404);
    guardNoRunningJobs(repoRow.id, 'target');

    const count = db
      .select({ id: schema.packages.id })
      .from(schema.packages)
      .where(eq(schema.packages.targetId, id))
      .all();
    if (count.length > 0) {
      throw new AppError(
        'CONFLICT',
        `target "${target.suite}" still holds ${count.length} package(s); remove them first`,
        409,
      );
    }

    db.delete(schema.envTargets).where(eq(schema.envTargets.id, id)).run();

    // The rebuild drops the target's dists/repodata from disk.
    const jobId = await enqueueRebuild(repoRow.id, envRow.id);
    recordAudit(request, 'target.delete', {
      type: 'env',
      id: envRow.id,
      label: `${repoRow.name}/${envRow.name}/${target.suite}`,
    });
    return { success: true, data: { jobId } };
  });
};

export default targetsRoutes;
