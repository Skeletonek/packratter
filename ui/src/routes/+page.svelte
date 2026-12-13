<script lang="ts">
  import { onMount } from 'svelte';
  import { resolve } from '$app/paths';
  import { goto } from '$app/navigation';
  import { api } from '$lib/api.js';
  import { showError } from '$lib/errorStore.js';
  import { toolchain } from '$lib/toolchainStore.js';
  import { distros, loadDistros, type DistroPreset } from '$lib/distroStore.js';
  import ArchEditor from '$lib/ArchEditor.svelte';
  import DistroLogoBox from '$lib/DistroLogoBox.svelte';
  import {
    DEFAULT_KEY_EXPIRY_MONTHS,
    EXPIRY_CHOICES,
    usesTargets as typeUsesTargets,
    type Repo,
  } from '$lib/types.js';

  interface TargetDraft {
    suite: string;
    codename: string;
    label: string;
    arches: string[];
  }

  interface PoolKeyOption {
    id: string;
    label: string;
    fingerprint: string;
    repos: { repo: string; active: boolean }[];
  }

  const VIEW_KEY = 'repoView';
  const viewFromStorage = (): 'grid' | 'list' => {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(VIEW_KEY);
      if (stored === 'grid' || stored === 'list') return stored;
    }
    return 'grid';
  };

  let repos: Repo[] = [];
  let name = '';
  let repoType = 'pacman';
  let envName = '';
  let keyMode: 'generate' | 'own' | 'pool' = 'generate';
  let keyExpiry = DEFAULT_KEY_EXPIRY_MONTHS;
  let privateKey = '';
  let passphrase = '';
  let poolKeys: PoolKeyOption[] = [];
  let chosenKeyId = '';
  let loading = true;
  let view = viewFromStorage();
  let targets: TargetDraft[] = [];
  let presetChoice = '';
  let customSuite = '';
  let customLabel = '';
  let customArches: string[] = [];
  let envArchs: string[] = [];

  $: presets = $distros ? (repoType === 'rpm' ? $distros.rpm : $distros.deb) : [];
  $: knownArches = $distros?.arches[repoType] ?? [];
  $: usesTargets = typeUsesTargets(repoType);

  function switchView(next: 'grid' | 'list') {
    view = next;
    localStorage.setItem(VIEW_KEY, next);
  }

  function addPreset(preset: DistroPreset) {
    if (targets.some((t) => t.suite === preset.suite)) return;
    targets = [
      ...targets,
      {
        suite: preset.suite,
        codename: preset.codename,
        label: preset.label,
        arches: [...preset.arches],
      },
    ];
    presetChoice = '';
  }

  function addCustom() {
    const suite = customSuite.trim().toLowerCase();
    if (!suite || targets.some((t) => t.suite === suite)) return;
    targets = [
      ...targets,
      {
        suite,
        codename: suite,
        label: customLabel.trim() || suite,
        arches: [...customArches],
      },
    ];
    customSuite = '';
    customLabel = '';
    customArches = [];
  }

  async function load() {
    const data = await api<Repo[]>('/api/v1/repos', undefined, 'LOAD_FAILED');
    if (!data) return;
    repos = data;
  }

  async function loadKeys() {
    // The keys endpoint is admin-only and this fetch is optional: non-admins
    // simply get no pool option, so failures stay silent.
    try {
      const res = await fetch('/api/v1/settings/keys');
      if (!res.ok) return;
      const json = await res.json();
      if (json.success) {
        poolKeys = json.data as PoolKeyOption[];
        if (!poolKeys.some((k) => k.id === chosenKeyId)) {
          chosenKeyId = poolKeys[0]?.id ?? '';
        }
      }
    } catch {
      // fall back to generate/import silently
    }
  }

  async function createRepo() {
    const data = await api<{ name: string }>('/api/v1/repos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        type: repoType,
        env: envName.trim() || undefined,
        ...(usesTargets && targets.length ? { targets } : {}),
        ...(usesTargets && targets.length === 0 && envArchs.length
          ? { defaultTargetArches: envArchs }
          : {}),
        ...(!usesTargets && envArchs.length ? { envArchs } : {}),
        ...(keyMode === 'own' && privateKey.trim()
          ? { privateKey: privateKey.trim(), passphrase: passphrase || undefined }
          : {}),
        ...(keyMode === 'generate' ? { keyExpiresInMonths: keyExpiry } : {}),
        ...(keyMode === 'pool' && chosenKeyId ? { keyId: chosenKeyId } : {}),
      }),
    }, 'CREATE_FAILED');
    if (!data) return;
    name = '';
    envName = '';
    repoType = 'pacman';
    keyMode = 'generate';
    keyExpiry = DEFAULT_KEY_EXPIRY_MONTHS;
    privateKey = '';
    passphrase = '';
    targets = [];
    envArchs = [];
    await load();
    await goto(resolve(`/repos/${data.name}`));
  }

  function typeLabel(label: string, cap: { ok: boolean; missing: string[]; disabledByConfig: boolean } | undefined): string {
    if (!cap) return label;
    if (cap.disabledByConfig) return `${label} (disabled)`;
    if (!cap.ok) return `${label} (unavailable: missing ${cap.missing.join(', ')})`;
    return label;
  }

  onMount(() => {
    loadDistros();
    loadKeys();
    load().finally(() => (loading = false));
  });
</script>

<div class="container">
  <div class="d-flex align-items-center justify-content-between gap-3 mb-4">
    <h1 class="mb-0">Repositories</h1>
    <div class="d-flex align-items-center gap-2">
      <div class="btn-group btn-group-sm" role="group" aria-label="View">
        <button
          type="button"
          class="btn btn-outline-secondary"
          class:active={view === 'grid'}
          aria-label="Grid view"
          on:click={() => switchView('grid')}
        >
          <i class="bi bi-grid-3x3-gap"></i>
        </button>
        <button
          type="button"
          class="btn btn-outline-secondary"
          class:active={view === 'list'}
          aria-label="List view"
          on:click={() => switchView('list')}
        >
          <i class="bi bi-list-ul"></i>
        </button>
      </div>
      <span class="badge text-bg-secondary">{repos.length}</span>
    </div>
  </div>

  {#if loading}
    <div class="d-flex align-items-center gap-2 text-body-secondary">
      <span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>
      Loading…
    </div>
  {:else if view === 'grid'}
    <div class="row row-cols-1 row-cols-md-2 row-cols-lg-3 g-3 mb-4">
      {#each repos as repo (repo.id)}
        <div class="col">
          <div class="card h-100 shadow-sm card-repo">
            <div class="card-body">
              <div class="d-flex align-items-start justify-content-between gap-2 mb-2">
                <h5 class="card-title mb-0">
                  <a href={resolve(`/repos/${repo.name}`)} class="text-decoration-none">{repo.name}</a>
                </h5>
                <DistroLogoBox type={repo.type} />
              </div>
              <p class="mb-2">
                {#each repo.envs as env (env.id)}
                  <span class="badge text-bg-secondary me-1">{env.name}</span>
                {/each}
              </p>
              <p class="card-text small text-body-secondary mb-0">
                {repo.packageCount}
                package{repo.packageCount === 1 ? '' : 's'}
              </p>
            </div>
          </div>
        </div>
      {:else}
        <div class="col-12">
          <div class="text-body-secondary">No repositories yet. Create one to get started.</div>
        </div>
      {/each}
    </div>
  {:else}
    <div class="table-responsive mb-4">
      <table class="table table-hover align-middle">
        <thead>
          <tr>
            <th></th>
            <th>Name</th>
            <th>Environments</th>
            <th>Packages</th>
          </tr>
        </thead>
        <tbody>
          {#each repos as repo (repo.id)}
            <tr>
              <td><DistroLogoBox type={repo.type} size="sm" /></td>
              <td><a href={resolve(`/repos/${repo.name}`)} class="text-decoration-none">{repo.name}</a></td>
              <td>
                {#each repo.envs as env (env.id)}
                  <span class="badge text-bg-secondary me-1">{env.name}</span>
                {/each}
              </td>
              <td>{repo.packageCount}</td>
            </tr>
          {:else}
            <tr><td colspan="4" class="text-body-secondary">No repositories yet. Create one to get started.</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}

  <div class="card shadow-sm">
    <div class="card-body">
      <h5 class="card-title">Create repository</h5>
      <form on:submit|preventDefault={createRepo} class="row g-2 align-items-end">
        <div class="col-md-4">
          <label for="repo-name" class="form-label">Name</label>
          <input
            id="repo-name"
            class="form-control"
            bind:value={name}
            placeholder="repo-name"
            required
            pattern="[a-z0-9-]+"
          />
        </div>
        <div class="col-md-3">
          <label for="repo-type" class="form-label">Type</label>
          <select id="repo-type" class="form-select" bind:value={repoType}>
            {#each Object.entries($toolchain ?? {}) as [name, cap] (name)}
              <option
                value={name}
                disabled={!cap.ok}
                title={!cap.ok ? (cap.disabledByConfig ? `DISABLE_${name.toUpperCase()}=1` : `missing tools: ${cap.missing.join(', ')}`) : undefined}
              >
                {typeLabel(name, cap)}
              </option>
            {:else}
              <option value="pacman">pacman</option>
              <option value="deb">deb</option>
              <option value="rpm">rpm</option>
              <option value="flatpak">flatpak</option>
            {/each}
          </select>
        </div>
        <div class="col-md-3">
          <label for="repo-env" class="form-label">First environment <span class="text-body-secondary small">(optional)</span></label>
          <input
            id="repo-env"
            class="form-control"
            bind:value={envName}
            placeholder="stable"
            pattern="[a-z0-9-]+"
          />
        </div>
        <div class="col-md-2">
          <button type="submit" class="btn btn-primary w-100">Create</button>
        </div>
      </form>
      {#if usesTargets}
        <div class="mt-3">
          <span class="form-label small fw-semibold mb-1 d-block">Distribution targets</span>
          <p class="small text-body-secondary mb-2">
            Each target is a separate suite (e.g. <code>noble</code>, <code>bookworm</code>) with its
            own package pool and arch allowlist. Leave empty for a single legacy suite named after the
            first environment.
          </p>
          {#each targets as t, i (t.suite)}
            <div class="mb-2 p-2 rounded bg-body-tertiary">
              <div class="d-flex align-items-center gap-2 mb-1">
                <span class="fw-semibold small">{t.label || t.suite}</span>
                <code class="small text-body-secondary">{t.suite}</code>
                <button
                  class="btn btn-sm btn-outline-danger ms-auto"
                  type="button"
                  aria-label={`Remove ${t.suite}`}
                  on:click={() => (targets = targets.filter((_, idx) => idx !== i))}
                >
                  <i class="bi bi-x-lg"></i>
                </button>
              </div>
              <ArchEditor known={knownArches} bind:value={t.arches} />
            </div>
          {/each}
          <div class="d-flex flex-wrap gap-2 align-items-center">
            <select class="form-select form-select-sm w-auto" bind:value={presetChoice}>
              <option value="">Add from preset…</option>
              {#each presets as preset (preset.id)}
                <option value={preset.id}>{preset.label}</option>
              {/each}
              <option value="__custom">Custom…</option>
            </select>
            {#if presetChoice === '__custom'}
              <input class="form-control form-control-sm w-auto" style="max-width: 9rem;" placeholder="suite (e.g. noble)" bind:value={customSuite} />
              <input class="form-control form-control-sm w-auto" style="max-width: 12rem;" placeholder="label (optional)" bind:value={customLabel} />
              <ArchEditor known={knownArches} bind:value={customArches} />
              <button class="btn btn-sm btn-outline-primary" type="button" on:click={addCustom}>Add</button>
            {:else if presetChoice}
              <button
                class="btn btn-sm btn-outline-primary"
                type="button"
                on:click={() => {
                  const preset = presets.find((p) => p.id === presetChoice);
                  if (preset) addPreset(preset);
                }}
              >
                Add target
              </button>
            {/if}
          </div>
          {#if targets.length === 0}
            <div class="mt-2">
              <span class="form-label small fw-semibold mb-1 d-block">
                Architectures <span class="text-body-secondary">(default target)</span>
              </span>
              <ArchEditor known={knownArches} bind:value={envArchs} />
              <p class="small text-body-secondary mt-1 mb-0">
                Applies to the single target created when no distribution target is added above;
                nothing selected allows every architecture.
              </p>
            </div>
          {/if}
        </div>
      {:else}
        <div class="mt-3">
          <span class="form-label small fw-semibold mb-1 d-block">
            Architectures <span class="text-body-secondary">(optional allowlist)</span>
          </span>
          <ArchEditor known={knownArches} bind:value={envArchs} />
          <p class="small text-body-secondary mt-1 mb-0">
            Nothing selected allows every architecture; "any" packages are always accepted.
          </p>
        </div>
      {/if}
      <div class="mt-2">
        <label for="key-mode" class="form-label small fw-semibold mb-1">Signing key</label>
        <select id="key-mode" class="form-select form-select-sm w-auto" bind:value={keyMode}>
          <option value="generate">Generate a new key</option>
          <option value="own">Import my own key</option>
          {#if poolKeys.length > 0}
            <option value="pool">Use an existing pool key</option>
          {/if}
        </select>
        {#if keyMode === 'generate'}
          <div class="d-flex align-items-center gap-2 mt-1">
            <label for="key-expiry" class="small text-body-secondary mb-0">Expires</label>
            <select id="key-expiry" class="form-select form-select-sm w-auto" bind:value={keyExpiry}>
              {#each EXPIRY_CHOICES as choice (choice.months)}
                <option value={choice.months}>{choice.label}</option>
              {/each}
            </select>
          </div>
        {:else if keyMode === 'own'}
          <div class="row g-2 mt-1">
            <div class="col-12">
              <textarea
                class="form-control form-control-sm font-monospace"
                rows="4"
                bind:value={privateKey}
                placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----"
              ></textarea>
            </div>
            <div class="col-12 col-sm-6">
              <input
                class="form-control form-control-sm"
                type="password"
                bind:value={passphrase}
                placeholder="Key passphrase (if any)"
                autocomplete="new-password"
              />
            </div>
          </div>
        {:else if keyMode === 'pool'}
          <div class="row g-2 mt-1">
            <div class="col-12 col-sm-6">
              <select class="form-select form-select-sm" bind:value={chosenKeyId}>
                {#each poolKeys as key (key.id)}
                  <option value={key.id}>
                    {key.label || key.fingerprint.slice(0, 16)}{key.repos.length ? ` (signs ${key.repos.length} repo${key.repos.length === 1 ? '' : 's'})` : ' (unused)'}
                  </option>
                {/each}
              </select>
              <div class="form-text small">
                One key can sign several repositories.
              </div>
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>
