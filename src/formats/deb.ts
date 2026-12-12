import { createHash, randomUUID } from 'node:crypto';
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
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { ensureRepoEnvDir } from '../lib/paths.js';
import { safeFilename } from '../lib/filename.js';
import { run } from '../lib/exec.js';
import { clearSign, detachSign, repoFingerprint } from '../gpg/index.js';
import { listTargets, toTargetRef } from '../lib/targets.js';
import type { EnvRef, PackageMeta, TargetRef, ValidationResult } from './types.js';

const COMPONENT = 'main';

function debDir(env: EnvRef): string {
  return join(ensureRepoEnvDir(env.repoId, env.id), 'deb');
}

function poolDir(env: EnvRef, target: TargetRef, arch: string): string {
  return join(debDir(env), 'pool', safeFilename(target.suite), safeFilename(arch));
}

function readMagic(path: string, length: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function readControl(tmpPath: string): { pkg: string; version: string; arch: string } {
  const result = spawnSync('dpkg-deb', ['-f', tmpPath, 'Package', 'Version', 'Architecture'], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.status !== 0) {
    throw new Error(`dpkg-deb failed: ${result.stderr || result.status}`);
  }
  // Output is one "Field: value" line per requested field; strip the label.
  const [pkg = '', version = '', arch = ''] = result.stdout
    .split('\n')
    .map((line) => line.replace(/^[A-Za-z-]+: /, '').trim());
  if (!pkg || !version || !arch) {
    throw new Error('missing required control fields');
  }
  return { pkg, version, arch };
}

function writeAtomic(path: string, data: Buffer | string): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function validate(tmpPath: string): ValidationResult {
  if (readMagic(tmpPath, 8).toString('latin1') !== '!<arch>\n') {
    return { ok: false, error: 'not a valid Debian package' };
  }
  try {
    readControl(tmpPath);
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
  if (!target) throw new Error('deb uploads require a distribution target');
  const { pkg, version, arch } = readControl(tmpPath);
  const filename = `${safeFilename(pkg)}_${safeFilename(version.replace(/^[0-9]+:/, ''))}_${safeFilename(arch)}.deb`;

  const dir = poolDir(env, target, arch);
  mkdirSync(dir, { recursive: true });
  renameSync(tmpPath, join(dir, filename));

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
  if (!target || !pkg.arch) return;
  try {
    unlinkSync(join(poolDir(env, target, pkg.arch), pkg.filename));
  } catch {}
}

export function promote(
  src: EnvRef,
  dst: EnvRef,
  pkg: { filename: string; arch: string | null; ref: string | null },
  srcTarget: TargetRef | null,
  dstTarget: TargetRef | null,
): void {
  if (!srcTarget || !dstTarget) throw new Error('deb promote requires distribution targets');
  if (!pkg.arch) throw new Error('package has no arch');
  const dir = poolDir(dst, dstTarget, pkg.arch);
  mkdirSync(dir, { recursive: true });
  linkSync(join(poolDir(src, srcTarget, pkg.arch), pkg.filename), join(dir, pkg.filename));
}

async function packagesFor(root: string, dirs: string[]): Promise<string> {
  const stanzas: string[] = [];
  for (const dir of dirs) {
    const { stdout } = await run('apt-ftparchive', ['packages', dir], {
      cwd: root,
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (stdout.trim()) stanzas.push(stdout.trimEnd());
  }
  return stanzas.length > 0 ? `${stanzas.join('\n')}\n` : '';
}

export async function rebuild(env: EnvRef, log: (line: string) => void): Promise<void> {
  const root = debDir(env);
  const distsRoot = join(root, 'dists');
  const targets = listTargets(env.id).map(toTargetRef);

  // Drop dists trees of removed targets so stale suites stop being served.
  if (existsSync(distsRoot)) {
    for (const entry of readdirSync(distsRoot)) {
      if (!targets.some((target) => safeFilename(target.suite) === entry)) {
        rmSync(join(distsRoot, entry), { recursive: true, force: true });
      }
    }
  }

  const fingerprint = repoFingerprint(env.repoId);
  if (!fingerprint) {
    throw new Error('repo has no signing key');
  }

  for (const target of targets) {
    const suite = safeFilename(target.suite);
    const targetPool = join(root, 'pool', suite);
    const distsDir = join(distsRoot, suite);

    const archs = existsSync(targetPool)
      ? readdirSync(targetPool).filter((entry) => {
          try {
            return readdirSync(join(targetPool, entry)).some((f) => f.endsWith('.deb'));
          } catch {
            return false;
          }
        })
      : [];

    if (archs.length === 0) {
      rmSync(distsDir, { recursive: true, force: true });
      continue;
    }

    const hasAll = archs.includes('all');
    for (const arch of archs) {
      const dirs =
        arch === 'all'
          ? [`pool/${suite}/all`]
          : [`pool/${suite}/${arch}`, ...(hasAll ? [`pool/${suite}/all`] : [])];
      const packages = await packagesFor(root, dirs);
      const outDir = join(distsDir, COMPONENT, `binary-${arch}`);
      mkdirSync(outDir, { recursive: true });
      writeAtomic(join(outDir, 'Packages'), packages);
      writeAtomic(join(outDir, 'Packages.gz'), gzipSync(Buffer.from(packages)));
      log(`wrote ${suite}/${COMPONENT}/binary-${arch}/Packages`);
    }

    const confPath = join(root, `.ftparchive-${randomUUID()}.conf`);
    writeFileSync(
      confPath,
      `APT::FTPArchive::Release {
  Origin "Packratter";
  Label "Packratter";
  Suite "${target.suite}";
  Codename "${target.codename}";
  Components "${COMPONENT}";
  Architectures "${archs.join(' ')}";
};
`,
    );
    let release: string;
    try {
      const result = await run(
        'apt-ftparchive',
        ['-c', confPath, 'release', distsDir],
        { env: { ...process.env, LC_ALL: 'C' } },
        log,
      );
      release = result.stdout;
    } finally {
      rmSync(confPath, { force: true });
    }
    writeAtomic(join(distsDir, 'Release'), release);

    await clearSign(
      env.repoId,
      fingerprint,
      join(distsDir, 'Release'),
      join(distsDir, 'InRelease'),
      log,
    );
    await detachSign(
      env.repoId,
      fingerprint,
      join(distsDir, 'Release'),
      join(distsDir, 'Release.gpg'),
      log,
      true,
    );
  }
}

export function serveHeaders(path: string): Record<string, string> {
  if (path.includes('/pool/')) {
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
  const suite = target?.suite ?? envName;
  return `curl -fsSL ${baseUrl}/r/${repoName}/${envName}/gpg-public-key \\
  | sudo gpg --dearmor -o /usr/share/keyrings/${repoName}.gpg

echo "deb [signed-by=/usr/share/keyrings/${repoName}.gpg] ${baseUrl}/r/${repoName}/${envName}/deb ${suite} main" \\
  | sudo tee /etc/apt/sources.list.d/${repoName}.list
sudo apt-get update
`;
}
