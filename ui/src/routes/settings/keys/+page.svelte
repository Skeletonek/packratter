<script lang="ts">
  import { onMount } from 'svelte';
  import { handleApiError } from '$lib/api.js';
  import { formatDate } from '$lib/format.js';
  import { showNotice } from '$lib/noticeStore.js';

  interface KeyRepo {
    repo: string;
    repoType: string;
    active: boolean;
  }

  interface KeyRow {
    id: string;
    label: string;
    fingerprint: string;
    source: string;
    algorithm: string | null;
    createdAt: number;
    expiresAt: number | null;
    expiryStatus: string;
    publicKey: string;
    repos: KeyRepo[];
  }

  const EXPIRY_CHOICES: { label: string; months: number }[] = [
    { label: '6 months', months: 6 },
    { label: '1 year', months: 12 },
    { label: '2 years', months: 24 },
    { label: '5 years', months: 60 },
    { label: 'never', months: 0 },
  ];

  let keys: KeyRow[] = [];
  let loaded = false;
  let copied: string | null = null;

  // add-key form
  let addMode: 'generate' | 'import' = 'generate';
  let addLabel = '';
  let addExpiry = 24;
  let addPrivateKey = '';
  let addPassphrase = '';
  let adding = false;

  // per-key inline expiry editor
  let expiryEdit: string | null = null;
  let expiryChoice = 24;

  // per-repo rotation form
  let rotating: string | null = null;
  let rotateMode: 'generate' | 'import' | 'pool' = 'generate';
  let rotateLabel = '';
  let rotateExpiry = 24;
  let rotatePrivateKey = '';
  let rotatePassphrase = '';
  let rotatePoolKey = '';

  // assign-a-pool-key form (same rotation endpoint, from the key's own row)
  let assigning: string | null = null;
  let assignRepo = '';
  let repos: string[] = [];

  /** Keys that could be made active for this repo. */
  function poolKeysFor(repo: string): KeyRow[] {
    return keys.filter((k) => !k.repos.some((l) => l.repo === repo && l.active));
  }

  $: expiringCount = keys.filter((k) => k.expiryStatus === 'expiring' || k.expiryStatus === 'expired')
    .length;

  onMount(() => void load());

  async function load() {
    const [keysRes, reposRes] = await Promise.all([
      fetch('/api/v1/settings/keys'),
      fetch('/api/v1/repos'),
    ]);
    if (keysRes.ok) {
      keys = (await keysRes.json()).data;
      loaded = true;
    } else {
      handleApiError('LOAD_FAILED', await keysRes.json());
      return;
    }
    if (reposRes.ok) {
      repos = ((await reposRes.json()).data as { name: string }[]).map((r) => r.name);
    }
    if (assigning && !repos.includes(assignRepo)) assigning = null;
  }

  function expiryBadge(key: KeyRow) {
    if (key.expiryStatus === 'expired') return { cls: 'text-bg-danger', text: 'expired' };
    if (key.expiryStatus === 'expiring')
      return { cls: 'text-bg-warning', text: `expires ${formatDate(key.expiresAt)}` };
    return null;
  }

  function copyPublic(key: KeyRow) {
    void navigator.clipboard?.writeText(key.publicKey);
    copied = key.fingerprint;
    setTimeout(() => (copied = null), 2000);
  }

  function download(key: KeyRow) {
    const url = URL.createObjectURL(new Blob([key.publicKey], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${key.label || 'key'}-${key.fingerprint.slice(-8)}.asc`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function addKey() {
    adding = true;
    try {
      const body =
        addMode === 'generate'
          ? { mode: 'generate', label: addLabel.trim() || undefined, expiresInMonths: addExpiry }
          : {
              mode: 'import',
              label: addLabel.trim() || undefined,
              privateKey: addPrivateKey.trim(),
              passphrase: addPassphrase || undefined,
            };
      const res = await fetch('/api/v1/settings/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!json.success) {
        handleApiError('KEY_CREATE_FAILED', json);
        return;
      }
      showNotice(
        addMode === 'generate'
          ? `Key ${json.data.fingerprint.slice(0, 16)}… generated — assign it to a repository below.`
          : 'Key imported into the pool.',
      );
      addLabel = '';
      addPrivateKey = '';
      addPassphrase = '';
      await load();
    } finally {
      adding = false;
    }
  }

  async function applyExpiry(key: KeyRow) {
    const expiresAt =
      expiryChoice === 0
        ? null
        : Math.floor(Date.now() / 1000) + expiryChoice * 30 * 86400;
    const res = await fetch(`/api/v1/settings/keys/${key.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('KEY_EXPIRY_FAILED', json);
      return;
    }
    expiryEdit = null;
    showNotice('Key expiry updated.');
    await load();
  }

  async function deleteKey(key: KeyRow) {
    if (
      !confirm(
        `Delete key "${key.label || key.fingerprint.slice(0, 16)}…"? Its private material is removed and repositories lose the old-key download for it.`,
      )
    )
      return;
    const res = await fetch(`/api/v1/settings/keys/${key.id}`, { method: 'DELETE' });
    const json = await res.json();
    if (!json.success) {
      handleApiError('KEY_DELETE_FAILED', json);
      return;
    }
    showNotice('Key deleted.');
    await load();
  }

  function startRotate(repo: string) {
    rotating = rotating === repo ? null : repo;
    rotateMode = 'generate';
    rotateLabel = '';
    rotateExpiry = 24;
    rotatePrivateKey = '';
    rotatePassphrase = '';
    rotatePoolKey = poolKeysFor(repo)[0]?.id ?? '';
  }

  async function confirmRotate(repo: string) {
    const body =
      rotateMode === 'generate'
        ? { generate: { label: rotateLabel.trim() || undefined, expiresInMonths: rotateExpiry } }
        : rotateMode === 'import'
          ? { privateKey: rotatePrivateKey.trim(), passphrase: rotatePassphrase || undefined }
          : { keyId: rotatePoolKey };
    const res = await fetch(`/api/v1/repos/${repo}/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('KEY_ROTATE_FAILED', json);
      return;
    }
    rotating = null;
    showNotice(`Key rotated for ${repo}; rebuild jobs are running.`);
    await load();
  }

  function startAssign(key: KeyRow) {
    assigning = assigning === key.id ? null : key.id;
    assignRepo = repos[0] ?? '';
  }

  async function confirmAssign(key: KeyRow) {
    if (!assignRepo) return;
    const res = await fetch(`/api/v1/repos/${assignRepo}/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyId: key.id }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('KEY_ASSIGN_FAILED', json);
      return;
    }
    assigning = null;
    showNotice(`Key assigned to ${assignRepo}; rebuild jobs are running.`);
    await load();
  }
</script>

<div class="card shadow-sm mb-4">
  <div class="card-body">
    <h5 class="card-title">Add a key</h5>
    <p class="small text-body-secondary mb-3">
      Generated keys expire after the selected period (default: 2 years) — the list below warns
      90 days ahead. Pool keys are assigned to repositories when creating or rotating them.
    </p>
    <form class="row g-2 align-items-end" on:submit|preventDefault={() => void addKey()}>
      <div class="col-12 col-sm-3">
        <label for="key-add-mode" class="form-label small mb-1">Source</label>
        <select id="key-add-mode" class="form-select form-select-sm" bind:value={addMode}>
          <option value="generate">Generate</option>
          <option value="import">Import</option>
        </select>
      </div>
      <div class="col-12 col-sm-4">
        <label for="key-add-label" class="form-label small mb-1">Label</label>
        <input
          id="key-add-label"
          class="form-control form-control-sm"
          placeholder="e.g. myrepo prod key"
          bind:value={addLabel}
        />
      </div>
      {#if addMode === 'generate'}
        <div class="col-12 col-sm-3">
          <label for="key-add-expiry" class="form-label small mb-1">Expires</label>
          <select id="key-add-expiry" class="form-select form-select-sm" bind:value={addExpiry}>
            {#each EXPIRY_CHOICES as choice (choice.months)}
              <option value={choice.months}>{choice.label}</option>
            {/each}
          </select>
        </div>
        <div class="col-12 col-sm-2">
          <button class="btn btn-sm btn-primary w-100" type="submit" disabled={adding}>
            {#if adding}Working…{:else}Generate{/if}
          </button>
        </div>
      {:else}
        <div class="col-12">
          <textarea
            class="form-control form-control-sm font-monospace"
            rows="4"
            bind:value={addPrivateKey}
            placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----"
          ></textarea>
        </div>
        <div class="col-12 col-sm-4">
          <input
            class="form-control form-control-sm"
            type="password"
            bind:value={addPassphrase}
            placeholder="Key passphrase (if any)"
            autocomplete="new-password"
          />
        </div>
        <div class="col-12 col-sm-2">
          <button class="btn btn-sm btn-primary w-100" type="submit" disabled={adding || !addPrivateKey.trim()}>
            {#if adding}Working…{:else}Import{/if}
          </button>
        </div>
      {/if}
    </form>
  </div>
</div>

<div class="card shadow-sm">
  <div class="card-body">
    <div class="d-flex align-items-center justify-content-between mb-2">
      <h5 class="card-title mb-0">GPG keys</h5>
      {#if expiringCount > 0}
        <span class="badge text-bg-warning">{expiringCount} key(s) need attention</span>
      {/if}
    </div>
    <p class="small text-body-secondary mb-3">
      One key can sign several repositories. Replaced keys stay downloadable by fingerprint so
      clients can transition at their own pace; their private material is dropped on rotation.
    </p>
    {#if loaded}
      {#if keys.length === 0}
        <p class="small text-body-secondary mb-0">
          No keys yet — every repository gets one when it is created.
        </p>
      {:else}
        <div class="table-responsive">
          <table class="table table-sm align-middle mb-0">
            <thead>
              <tr>
                <th class="small text-body-secondary">Key</th>
                <th class="small text-body-secondary">Status</th>
                <th class="small text-body-secondary">Algorithm</th>
                <th class="small text-body-secondary">Created</th>
                <th class="small text-body-secondary">Expires</th>
                <th class="small text-body-secondary">Repositories</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each keys as key (key.id)}
                {@const badge = expiryBadge(key)}
                {@const activeRepo = key.repos.find((r) => r.active)}
                <tr>
                  <td>
                    <div class="fw-semibold">{key.label || key.fingerprint.slice(0, 16) + '…'}</div>
                    <code class="small text-body-secondary">{key.fingerprint}</code>
                  </td>
                  <td>
                    {#if badge}
                      <span class="badge {badge.cls}">{badge.text}</span>
                    {:else if activeRepo}
                      <span class="badge text-bg-success">signing</span>
                    {:else}
                      <span class="badge text-bg-secondary">in pool</span>
                    {/if}
                    <span class="badge border text-body-secondary ms-1">{key.source}</span>
                  </td>
                  <td class="small">{key.algorithm ?? '—'}</td>
                  <td class="small">{formatDate(key.createdAt)}</td>
                  <td class="small">
                    {#if expiryEdit === key.id}
                      <div class="d-flex gap-1">
                        <select class="form-select form-select-sm" bind:value={expiryChoice}>
                          {#each EXPIRY_CHOICES as choice (choice.months)}
                            <option value={choice.months}>{choice.label}</option>
                          {/each}
                        </select>
                        <button class="btn btn-sm btn-primary" on:click={() => void applyExpiry(key)}>Set</button>
                      </div>
                    {:else}
                      <button
                        class="btn btn-sm btn-link p-0 text-decoration-none"
                        on:click={() => { expiryEdit = key.id; }}
                        title="Change the key expiry"
                      >
                        {key.expiresAt === null ? 'never' : formatDate(key.expiresAt)}
                      </button>
                    {/if}
                  </td>
                  <td class="small">
                    {#each key.repos as link (link.repo)}
                      <span class="badge me-1" class:text-bg-primary={link.active} class:text-bg-secondary={!link.active}>
                        {link.repo}
                      </span>
                    {:else}
                      <span class="text-body-secondary">—</span>
                    {/each}
                  </td>
                  <td class="text-end text-nowrap">
                    <button
                      type="button"
                      class="btn btn-sm btn-outline-secondary me-1"
                      on:click={() => copyPublic(key)}
                    >
                      {copied === key.fingerprint ? 'Copied' : 'Copy'}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-outline-secondary"
                      title="Download the armored public key"
                      aria-label="Download the armored public key"
                      on:click={() => download(key)}
                    >
                      <i class="bi bi-download"></i>
                    </button>
                    {#if activeRepo}
                      <button
                        type="button"
                        class="btn btn-sm btn-outline-primary ms-1"
                        on:click={() => startRotate(activeRepo.repo)}
                      >
                        Rotate {activeRepo.repo}
                      </button>
                    {:else}
                      <button
                        type="button"
                        class="btn btn-sm btn-outline-primary ms-1"
                        disabled={repos.length === 0}
                        title={repos.length === 0 ? 'no repositories exist yet' : 'Make this key the signing key of a repository'}
                        on:click={() => startAssign(key)}
                      >
                        Assign to repo
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-outline-danger ms-1"
                        aria-label="Delete key"
                        on:click={() => void deleteKey(key)}
                      >
                        <i class="bi bi-trash"></i>
                      </button>
                    {/if}
                  </td>
                </tr>
                {#if rotating && activeRepo && rotating === activeRepo.repo}
                  <tr>
                    <td colspan="7" class="bg-body-tertiary">
                      <div class="p-2">
                        <p class="small text-warning mb-2">
                          <i class="bi bi-exclamation-triangle me-1"></i>
                          Metadata is re-signed with the new key. Clients pinned to the old key must
                          install the new one; the old public key stays downloadable here.
                        </p>
                        <div class="d-flex flex-wrap gap-2 align-items-center">
                          <select class="form-select form-select-sm w-auto" bind:value={rotateMode}>
                            <option value="generate">Generate a new key</option>
                            <option value="import">Import a key</option>
                            {#if poolKeysFor(activeRepo.repo).length > 0}<option value="pool">Use a pool key</option>{/if}
                          </select>
                          {#if rotateMode === 'generate'}
                            <input class="form-control form-control-sm w-auto" style="max-width: 14rem;" placeholder="label (optional)" bind:value={rotateLabel} />
                            <select class="form-select form-select-sm w-auto" bind:value={rotateExpiry}>
                              {#each EXPIRY_CHOICES as choice (choice.months)}
                                <option value={choice.months}>{choice.label}</option>
                              {/each}
                            </select>
                          {:else if rotateMode === 'import'}
                            <textarea
                              class="form-control form-control-sm font-monospace w-100 mb-2"
                              rows="4"
                              bind:value={rotatePrivateKey}
                              placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----"
                            ></textarea>
                            <input
                              class="form-control form-control-sm w-auto"
                              type="password"
                              style="max-width: 260px"
                              bind:value={rotatePassphrase}
                              placeholder="Key passphrase (if any)"
                              autocomplete="new-password"
                            />
                          {:else}
                            <select class="form-select form-select-sm w-auto" bind:value={rotatePoolKey}>
                              {#each poolKeysFor(activeRepo.repo) as poolKey (poolKey.id)}
                                <option value={poolKey.id}>{poolKey.label || poolKey.fingerprint.slice(0, 16)}</option>
                              {/each}
                            </select>
                          {/if}
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={rotateMode === 'import' && !rotatePrivateKey.trim()}
                            on:click={() => void confirmRotate(activeRepo.repo)}
                          >
                            Rotate and re-sign
                          </button>
                          <button type="button" class="btn btn-sm btn-outline-secondary" on:click={() => (rotating = null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>
                {/if}
                {#if assigning === key.id && !activeRepo}
                  <tr>
                    <td colspan="7" class="bg-body-tertiary">
                      <div class="p-2">
                        <p class="small text-warning mb-2">
                          <i class="bi bi-exclamation-triangle me-1"></i>
                          The repository's metadata is re-signed with this key. Clients pinned to its
                          current key must install this one.
                        </p>
                        <div class="d-flex flex-wrap gap-2 align-items-center">
                          <select class="form-select form-select-sm w-auto" bind:value={assignRepo}>
                            {#each repos as repo (repo)}
                              <option value={repo}>{repo}</option>
                            {/each}
                          </select>
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={!assignRepo}
                            on:click={() => void confirmAssign(key)}
                          >
                            Assign and re-sign
                          </button>
                          <button type="button" class="btn btn-sm btn-outline-secondary" on:click={() => (assigning = null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {:else}
      <p class="small text-body-secondary mb-0">Loading…</p>
    {/if}
  </div>
</div>
