import { writable } from 'svelte/store';

export interface DistroPreset {
  id: string;
  label: string;
  suite: string;
  codename: string;
  arches: string[];
}

export interface DistroCatalog {
  deb: DistroPreset[];
  rpm: DistroPreset[];
  arches: { pacman: string[]; flatpak: string[]; deb: string[]; rpm: string[] };
}

/** Distribution presets served by the server; null = not loaded yet. */
export const distros = writable<DistroCatalog | null>(null);

let started = false;

/** Fetches the catalog once per page load. */
export async function loadDistros(): Promise<void> {
  if (started) return;
  started = true;
  try {
    const res = await fetch('/api/v1/distros');
    const json = await res.json();
    if (json.success) distros.set(json.data);
  } catch {
    // The forms fall back to manual suite entry when presets are unavailable.
  }
}
