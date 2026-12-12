import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { applyMigrations, db } from '../src/db/index.js';
import * as schema from '../src/db/schema.js';
import { AppError } from '../src/errors.js';
import {
  archAllowed,
  createDefaultTarget,
  createTarget,
  listTargets,
  parseArches,
  resolveSuite,
  targetBySuite,
  toTargetRef,
} from '../src/lib/targets.js';
import { distroPresets } from '../src/lib/distros.js';

function insertEnv(): string {
  const repoId = randomUUID();
  db.insert(schema.repos)
    .values({ id: repoId, name: `t-${repoId.slice(0, 8)}`, type: 'deb', createdAt: 1 })
    .run();
  const envId = randomUUID();
  db.insert(schema.envs).values({ id: envId, repoId, name: 'stable' }).run();
  return envId;
}

beforeAll(() => {
  applyMigrations();
});

describe('arch allowlists', () => {
  it('treats any-arch values as always allowed', () => {
    expect(archAllowed([], 'amd64')).toBe(true);
    expect(archAllowed(['amd64'], 'amd64')).toBe(true);
    expect(archAllowed(['amd64'], 'arm64')).toBe(false);
    expect(archAllowed(['amd64'], 'all')).toBe(true);
    expect(archAllowed(['x86_64'], 'noarch')).toBe(true);
    expect(archAllowed(['x86_64'], 'any')).toBe(true);
    expect(archAllowed(['amd64'], null)).toBe(false);
  });

  it('parses comma lists', () => {
    expect(parseArches('amd64, arm64,')).toEqual(['amd64', 'arm64']);
    expect(parseArches(null)).toEqual([]);
  });
});

describe('target creation', () => {
  it('resolves a preset into suite, codename, label and arches', () => {
    const envId = insertEnv();
    const target = createTarget('deb', envId, { preset: 'ubuntu-24.04' });
    expect(target.suite).toBe('noble');
    expect(target.codename).toBe('noble');
    expect(target.label).toBe('Ubuntu 24.04 (noble)');
    expect(parseArches(target.arches)).toContain('amd64');
  });

  it('lets explicit fields override the preset', () => {
    const envId = insertEnv();
    const target = createTarget('deb', envId, {
      preset: 'debian-12',
      arches: ['arm64', 'all'],
    });
    expect(target.suite).toBe('bookworm');
    expect(parseArches(target.arches)).toEqual(['arm64', 'all']);
  });

  it('rejects unknown presets, invalid suites and duplicates', () => {
    const envId = insertEnv();
    expect(() => createTarget('deb', envId, { preset: 'no-such-distro' })).toThrow(AppError);
    expect(() => createTarget('deb', envId, { arches: ['amd64'] })).toThrow(/suite is required/);
    expect(() => createTarget('deb', envId, { suite: 'Bad Suite' })).toThrow(/a-z/);
    expect(() => createTarget('deb', envId, { suite: 'ok', arches: ['AMD64!'] })).toThrow(
      /invalid architecture/,
    );

    createTarget('deb', envId, { suite: 'noble' });
    expect(() => createTarget('deb', envId, { suite: 'noble' })).toThrow(/already exists/);
  });

  it('rejects targets on pacman envs', () => {
    const repoId = randomUUID();
    db.insert(schema.repos)
      .values({ id: repoId, name: `p-${repoId.slice(0, 8)}`, type: 'pacman', createdAt: 1 })
      .run();
    const envId = randomUUID();
    db.insert(schema.envs).values({ id: envId, repoId, name: 'stable' }).run();
    expect(() => createTarget('pacman', envId, { suite: 'x' })).toThrow(/deb and rpm/);
  });

  it('creates the legacy default target per format', () => {
    const debEnv = insertEnv();
    const debDefault = createDefaultTarget('deb', debEnv, 'stable');
    expect(debDefault.suite).toBe('stable');
    expect(debDefault.codename).toBe('stable');
    expect(debDefault.arches).toBe('');

    const repoId = randomUUID();
    db.insert(schema.repos)
      .values({ id: repoId, name: `r-${repoId.slice(0, 8)}`, type: 'rpm', createdAt: 1 })
      .run();
    const rpmEnv = randomUUID();
    db.insert(schema.envs).values({ id: rpmEnv, repoId, name: 'stable' }).run();
    const rpmDefault = createDefaultTarget('rpm', rpmEnv, 'stable');
    // '' keeps files at the env's rpm root so existing baseurls stay valid
    expect(rpmDefault.suite).toBe('');
  });

  it('lists, resolves and converts targets', () => {
    const envId = insertEnv();
    createTarget('deb', envId, { suite: 'jammy' });
    createTarget('deb', envId, { suite: 'noble' });

    const all = listTargets(envId);
    expect(all.map((t) => t.suite).sort()).toEqual(['jammy', 'noble']);
    expect(targetBySuite(envId, 'noble')?.suite).toBe('noble');

    const ref = toTargetRef(all[0]);
    expect(ref.arches).toEqual(parseArches(all[0].arches));
    expect(ref.suite).toBe(all[0].suite);
  });

  it('resolves the effective suite of a target input', () => {
    expect(resolveSuite('deb', { suite: 'custom' })).toBe('custom');
    expect(resolveSuite('deb', { preset: 'ubuntu-22.04' })).toBe('jammy');
    expect(resolveSuite('rpm', { preset: 'el9' })).toBe('el9');
    expect(() => resolveSuite('deb', {})).toThrow(/required/);
    expect(() => resolveSuite('deb', { preset: 'missing' })).toThrow(/unknown distribution/);
  });

  it('keeps deb and rpm preset catalogs separate', () => {
    expect(distroPresets('deb').some((p) => p.id === 'ubuntu-24.04')).toBe(true);
    expect(distroPresets('deb').some((p) => p.id === 'el9')).toBe(false);
    expect(distroPresets('rpm').some((p) => p.id === 'el9')).toBe(true);
  });
});
