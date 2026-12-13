import type { RepoType } from '../formats/index.js';

export interface DistroPreset {
  id: string;
  /** Human-readable name, e.g. "Ubuntu 24.04 (noble)". */
  label: string;
  /** APT suite and on-disk directory label (rpm: directory slug). */
  suite: string;
  /** APT Codename; equals the suite for deb. */
  codename: string;
  /** Default arch allowlist; the user can edit it after picking a preset. */
  arches: string[];
}

const debPresets: DistroPreset[] = [
  {
    id: 'debian-12',
    label: 'Debian 12 (bookworm)',
    suite: 'bookworm',
    codename: 'bookworm',
    arches: ['amd64', 'arm64', 'armhf', 'i386', 'all'],
  },
  {
    id: 'debian-13',
    label: 'Debian 13 (trixie)',
    suite: 'trixie',
    codename: 'trixie',
    arches: ['amd64', 'arm64', 'armhf', 'i386', 'all'],
  },
  {
    id: 'ubuntu-22.04',
    label: 'Ubuntu 22.04 (jammy)',
    suite: 'jammy',
    codename: 'jammy',
    arches: ['amd64', 'arm64', 'i386', 'all'],
  },
  {
    id: 'ubuntu-24.04',
    label: 'Ubuntu 24.04 (noble)',
    suite: 'noble',
    codename: 'noble',
    arches: ['amd64', 'arm64', 'all'],
  },
  {
    id: 'ubuntu-26.04',
    label: 'Ubuntu 26.04 (resolute)',
    suite: 'resolute',
    codename: 'resolute',
    arches: ['amd64', 'arm64', 'all'],
  },
  {
    id: 'ubuntu-26.10',
    label: 'Ubuntu 26.10 (stonking)',
    suite: 'stonking',
    codename: 'stonking',
    arches: ['amd64', 'arm64', 'all'],
  },
];

const rpmPresets: DistroPreset[] = [
  {
    id: 'el8',
    label: 'Enterprise Linux 8',
    suite: 'el8',
    codename: 'el8',
    arches: ['x86_64', 'aarch64'],
  },
  {
    id: 'el9',
    label: 'Enterprise Linux 9',
    suite: 'el9',
    codename: 'el9',
    arches: ['x86_64', 'aarch64'],
  },
  {
    id: 'el10',
    label: 'Enterprise Linux 10',
    suite: 'el10',
    codename: 'el10',
    arches: ['x86_64', 'aarch64'],
  },
  {
    id: 'fedora-44',
    label: 'Fedora 44',
    suite: 'fedora-44',
    codename: 'fedora-44',
    arches: ['x86_64', 'aarch64'],
  },
  {
    id: 'fedora-45',
    label: 'Fedora 45',
    suite: 'fedora-45',
    codename: 'fedora-45',
    arches: ['x86_64', 'aarch64'],
  },
];

/** Arch suggestions for the pacman/flatpak per-env allowlist. */
export const PACMAN_ARCHES = ['x86_64', 'aarch64', 'riscv64'];
export const FLATPAK_ARCHES = ['x86_64', 'aarch64'];

/** Known architectures per format; the UI also accepts custom entries. */
export const DEB_ARCHES = ['amd64', 'arm64', 'armhf', 'i386', 'riscv64', 'ppc64el', 's390x', 'all'];
export const RPM_ARCHES = ['x86_64', 'aarch64', 'ppc64le', 's390x', 'riscv64', 'noarch'];

export function knownArches(type: RepoType): string[] {
  switch (type) {
    case 'deb':
      return DEB_ARCHES;
    case 'rpm':
      return RPM_ARCHES;
    case 'pacman':
      return PACMAN_ARCHES;
    case 'flatpak':
      return FLATPAK_ARCHES;
  }
}

export function distroPresets(type: RepoType): DistroPreset[] {
  return type === 'rpm' ? rpmPresets : debPresets;
}

export function resolvePreset(type: RepoType, id: string): DistroPreset | undefined {
  return distroPresets(type).find((preset) => preset.id === id);
}
