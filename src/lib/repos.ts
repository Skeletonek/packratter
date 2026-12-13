import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { AppError } from '../errors.js';
import { listTargets, toTargetRef } from './targets.js';
import type { TargetRef } from '../formats/types.js';

// Repos and envs are addressed by name in URLs (both names are UNIQUE per parent).
export function resolveRepo(repoParam: string) {
  const row = db.select().from(schema.repos).where(eq(schema.repos.name, repoParam)).all()[0];
  if (!row) throw new AppError('NOT_FOUND', 'repo not found', 404);
  return row;
}

export function resolveEnv(repoId: string, envName: string) {
  const row = db
    .select()
    .from(schema.envs)
    .where(and(eq(schema.envs.repoId, repoId), eq(schema.envs.name, envName)))
    .all()[0];
  if (!row) throw new AppError('NOT_FOUND', 'env not found', 404);
  return row;
}

/** Refuse destructive verbs while queued/running jobs may still write files. */
export function guardNoRunningJobs(repoId: string, subject: string): void {
  const busy = db
    .select({ id: schema.jobs.id })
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

/** The env's targets as the format/route-facing shape. */
export function listTargetRefs(envId: string): TargetRef[] {
  return listTargets(envId).map(toTargetRef);
}
