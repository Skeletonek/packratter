import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureRepoEnvDir, repoEnvDir } from '../lib/paths.js';
import { safeFilename } from '../lib/filename.js';
import { run } from '../lib/exec.js';
import { detachSign, repoFingerprint } from '../gpg/index.js';
import { listTargets, toTargetRef } from '../lib/targets.js';
import type { EnvRef, PackageMeta, TargetRef, ValidationResult } from './types.js';

function rpmDir(env: EnvRef): string {
  return join(ensureRepoEnvDir(env.repoId, env.id), 'rpm');
}

function rpmRoot(env: EnvRef): string {
  return join(repoEnvDir(env.repoId, env.id), 'rpm');
}

/** A target's repo root; the legacy '' suite keeps the env's rpm root. */
function targetDir(root: string, target: TargetRef): string {
  return target.suite ? join(root, safeFilename(target.suite)) : root;
}

function hasRpmMagic(tmpPath: string): boolean {
  const fd = openSync(tmpPath, 'r');
  try {
    const buf = Buffer.alloc(4);
    const read = readSync(fd, buf, 0, 4, 0);
    return read === 4 && buf[0] === 0xed && buf[1] === 0xab && buf[2] === 0xee && buf[3] === 0xdb;
  } finally {
    closeSync(fd);
  }
}

function readRpmMeta(tmpPath: string): { name: string; version: string; arch: string } {
  const result = spawnSync(
    'rpm',
    ['-qp', '--qf', '%{NAME}\n%{VERSION}-%{RELEASE}\n%{ARCH}\n', tmpPath],
    {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    },
  );
  if (result.status !== 0) {
    throw new Error(`rpm -qp failed: ${result.stderr || result.status}`);
  }
  const [name = '', version = '', arch = ''] = result.stdout.split('\n').map((line) => line.trim());
  if (!name || !version || !arch) {
    throw new Error('missing required rpm metadata');
  }
  return { name, version, arch };
}

export function validate(tmpPath: string): ValidationResult {
  if (!hasRpmMagic(tmpPath)) {
    return { ok: false, error: 'not a valid RPM package' };
  }
  try {
    readRpmMeta(tmpPath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export function ingest(
  env: EnvRef,
  tmpPath: string,
  bytes: Buffer,
  target: TargetRef | null,
): PackageMeta {
  if (!target) throw new Error('rpm uploads require a distribution target');
  const { name, version, arch } = readRpmMeta(tmpPath);
  const filename = `${safeFilename(name)}-${safeFilename(version)}.${safeFilename(arch)}.rpm`;

  const packagesDir = join(targetDir(rpmDir(env), target), 'packages');
  mkdirSync(packagesDir, { recursive: true });
  renameSync(tmpPath, join(packagesDir, filename));

  return {
    filename,
    version,
    arch,
    ref: null,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

export function removePackage(
  env: EnvRef,
  pkg: { filename: string; arch: string | null; ref: string | null },
  target: TargetRef | null,
): void {
  if (!target) return;
  try {
    unlinkSync(join(targetDir(rpmRoot(env), target), 'packages', pkg.filename));
  } catch {}
}

export function promote(
  src: EnvRef,
  dst: EnvRef,
  pkg: { filename: string; arch: string | null; ref: string | null },
  srcTarget: TargetRef | null,
  dstTarget: TargetRef | null,
): void {
  if (!srcTarget || !dstTarget) throw new Error('rpm promote requires distribution targets');
  const packagesDir = join(targetDir(rpmDir(dst), dstTarget), 'packages');
  mkdirSync(packagesDir, { recursive: true });
  linkSync(
    join(targetDir(rpmRoot(src), srcTarget), 'packages', pkg.filename),
    join(packagesDir, pkg.filename),
  );
}

export async function rebuild(env: EnvRef, log: (line: string) => void): Promise<void> {
  const root = rpmDir(env);
  const targets = listTargets(env.id).map(toTargetRef);

  // Drop repodata of removed targets (suite subdirectories only; the legacy
  // '' suite lives at the root, so its packages/repodata dirs are exempt).
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name === 'packages' || entry.name === 'repodata') continue;
      if (entry.isDirectory() && !targets.some((t) => safeFilename(t.suite) === entry.name)) {
        rmSync(join(root, entry.name), { recursive: true, force: true });
      }
    }
  }

  const fingerprint = repoFingerprint(env.repoId);
  if (!fingerprint) {
    throw new Error('repo has no signing key');
  }

  for (const target of targets) {
    const dir = targetDir(root, target);
    const packagesDir = join(dir, 'packages');
    const hasPackages =
      existsSync(packagesDir) && readdirSync(packagesDir).some((f) => f.endsWith('.rpm'));

    if (!hasPackages) {
      rmSync(join(dir, 'repodata'), { recursive: true, force: true });
      continue;
    }

    await run(
      'createrepo_c',
      ['--update', '--general-compress-type=zstd', dir],
      { env: { ...process.env, LC_ALL: 'C' } },
      log,
    );

    await detachSign(
      env.repoId,
      fingerprint,
      join(dir, 'repodata', 'repomd.xml'),
      join(dir, 'repodata', 'repomd.xml.asc'),
      log,
      true,
    );
  }
}

export function serveHeaders(path: string): Record<string, string> {
  if (path.endsWith('.rpm')) {
    return { 'cache-control': 'max-age=31536000, immutable' };
  }
  return { 'cache-control': 'no-cache' };
}

export function setupSnippet(
  repoName: string,
  baseUrl: string,
  envName: string,
  _fingerprint: string,
  target?: TargetRef | null,
): string {
  const base = target?.suite
    ? `${baseUrl}/r/${repoName}/${envName}/rpm/${target.suite}`
    : `${baseUrl}/r/${repoName}/${envName}/rpm`;
  return `sudo tee /etc/yum.repos.d/${repoName}.repo > /dev/null <<EOF
[${repoName}]
name=${repoName}
baseurl=${base}
enabled=1
gpgcheck=0
repo_gpgcheck=1
gpgkey=${baseUrl}/r/${repoName}/${envName}/gpg-public-key
EOF

sudo dnf makecache --refresh
`;
}
