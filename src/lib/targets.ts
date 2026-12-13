import { and, asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { AppError } from '../errors.js';
import { nowSeconds } from './time.js';
import { resolvePreset } from './distros.js';
import type { RepoType } from '../formats/index.js';
import type { TargetRef } from '../formats/types.js';

export type EnvTarget = typeof schema.envTargets.$inferSelect;

export function listTargets(envId: string): EnvTarget[] {
  return db
    .select()
    .from(schema.envTargets)
    .where(eq(schema.envTargets.envId, envId))
    .orderBy(asc(schema.envTargets.sortIndex), asc(schema.envTargets.createdAt))
    .all();
}

export function targetById(envId: string, id: string): EnvTarget | undefined {
  return db
    .select()
    .from(schema.envTargets)
    .where(and(eq(schema.envTargets.envId, envId), eq(schema.envTargets.id, id)))
    .all()[0];
}

export function targetBySuite(envId: string, suite: string): EnvTarget | undefined {
  return db
    .select()
    .from(schema.envTargets)
    .where(and(eq(schema.envTargets.envId, envId), eq(schema.envTargets.suite, suite)))
    .all()[0];
}

export function toTargetRef(row: EnvTarget): TargetRef {
  return {
    id: row.id,
    suite: row.suite,
    codename: row.codename,
    label: row.label,
    arches: parseArches(row.arches),
  };
}

export function parseArches(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((arch) => arch.trim())
    .filter(Boolean);
}

export function formatArchesInput(arches: string[]): string {
  return [...new Set(arches)].join(',');
}

/** The effective suite of a target input: an explicit suite, else the preset's. */
export function resolveSuite(type: RepoType, input: { preset?: string; suite?: string }): string {
  if (input.suite) return input.suite;
  if (input.preset) {
    const preset = resolvePreset(type, input.preset);
    if (!preset) {
      throw new AppError('BAD_REQUEST', `unknown distribution preset "${input.preset}"`, 400);
    }
    return preset.suite;
  }
  throw new AppError('BAD_REQUEST', 'suite or preset is required', 400);
}

/**
 * The arch allowlist only ever restricts concrete architectures — the
 * "any-arch" values (deb: all, rpm: noarch, pacman: any) are
 * distribution-independent and always accepted.
 */
const WILDCARD_ARCHES = new Set(['all', 'noarch', 'any']);

export function archAllowed(allowlist: string[], arch: string | null): boolean {
  if (allowlist.length === 0) return true;
  if (!arch) return false;
  return WILDCARD_ARCHES.has(arch) || allowlist.includes(arch);
}

export interface TargetInput {
  preset?: string;
  suite?: string;
  codename?: string;
  label?: string;
  arches?: string[];
}

/** Normalizes preset + explicit fields into a validated target row. */
export function normalizeTargetInput(
  type: RepoType,
  envId: string,
  input: TargetInput,
): { suite: string; codename: string; label: string; arches: string } {
  const preset = input.preset ? resolvePreset(type, input.preset) : undefined;
  if (input.preset && !preset) {
    throw new AppError('BAD_REQUEST', `unknown distribution preset "${input.preset}"`, 400);
  }

  const suite = input.suite ?? preset?.suite;
  if (!suite) {
    throw new AppError('BAD_REQUEST', 'suite is required', 400);
  }
  if (!/^[a-z0-9-]+$/.test(suite)) {
    throw new AppError('BAD_REQUEST', 'suite may only contain a-z, 0-9 and dashes', 400);
  }
  if (targetBySuite(envId, suite)) {
    throw new AppError('CONFLICT', `target "${suite}" already exists in this environment`, 409);
  }

  const arches = input.arches ?? preset?.arches ?? [];
  for (const arch of arches) {
    if (!/^[a-z0-9_]+$/.test(arch)) {
      throw new AppError('BAD_REQUEST', `invalid architecture "${arch}"`, 400);
    }
  }

  return {
    suite,
    codename: input.codename ?? preset?.codename ?? suite,
    label: input.label ?? preset?.label ?? suite,
    arches: formatArchesInput(arches),
  };
}

export function createTarget(type: RepoType, envId: string, input: TargetInput): EnvTarget {
  if (type !== 'deb' && type !== 'rpm') {
    throw new AppError('BAD_REQUEST', 'targets only apply to deb and rpm repositories', 400);
  }
  const values = normalizeTargetInput(type, envId, input);
  const row = {
    id: randomUUID(),
    envId,
    ...values,
    sortIndex: listTargets(envId).length,
    createdAt: nowSeconds(),
  };
  db.insert(schema.envTargets).values(row).run();
  return db.select().from(schema.envTargets).where(eq(schema.envTargets.id, row.id)).all()[0];
}

/** The legacy single target when a deb/rpm env was created without targets. */
export function createDefaultTarget(
  type: RepoType,
  envId: string,
  envName: string,
  arches?: string[],
): EnvTarget {
  // deb: suite/codename = env name, matching pre-0017 behavior. rpm: '' keeps
  // files at the env's rpm root so existing client baseurls stay valid. The
  // suite comes from validated env names, so no re-validation is needed.
  const values =
    type === 'rpm'
      ? { suite: '', codename: '', label: envName, arches: formatArchesInput(arches ?? []) }
      : {
          suite: envName,
          codename: envName,
          label: envName,
          arches: formatArchesInput(arches ?? []),
        };
  const row = {
    id: randomUUID(),
    envId,
    ...values,
    sortIndex: 0,
    createdAt: nowSeconds(),
  };
  db.insert(schema.envTargets).values(row).run();
  return db.select().from(schema.envTargets).where(eq(schema.envTargets.id, row.id)).all()[0];
}
