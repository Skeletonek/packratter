<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { api, apiPage } from '$lib/api.js';
  import { showError } from '$lib/errorStore.js';
  import { showNotice } from '$lib/noticeStore.js';
  import { formatBytes, formatDate, keyExpiryBadge } from '$lib/format.js';
  import { loadDistros } from '$lib/distroStore.js';
  import DistroLogoBox from '$lib/DistroLogoBox.svelte';
  import JobsPanel from '$lib/JobsPanel.svelte';
  import PromotePanel from '$lib/PromotePanel.svelte';
  import UploadCard from '$lib/UploadCard.svelte';
  import RepoSettingsPanel from '$lib/RepoSettingsPanel.svelte';
  import { usesTargets, type ActiveKey, type Env, type Package, type Repo } from '$lib/types.js';

  const repoName = page.params.repo;

  let repoType = 'pacman';
  let envs: Env[] = [];
  let activeEnv = 'stable';
  let packages: Package[] = [];
  let pkgCount = 0;
  let search = '';
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let branchMode = 'env';
  let savedBranchMode = 'env';
  let allUsers = false;
  let yourRole = 'viewer';
  let snippet = '';
  let copied: Record<string, boolean> = {};
  let activeTab = 'packages';
  let showNewEnv = false;
  let newEnvName = '';
  let snippetTarget = '';
  let activeKey: ActiveKey | null = null;
  let repoId = '';
  let repoCreated = 0;

  $: envTargets = envs.find((e) => e.name === activeEnv)?.targets ?? [];
  $: activeEnvRow = envs.find((e) => e.name === activeEnv) ?? null;
  $: keyBadge = activeKey === null ? null : keyExpiryBadge(activeKey.status, activeKey.expiresAt);
  // Pacman snippets mix shell commands and an /etc/pacman.conf section; only the
  // section belongs in the conf file, so split at the blank line before "[repo]".
  $: pacmanSnippetParts = (() => {
    if (repoType !== 'pacman') return null;
    const idx = snippet.indexOf('\n\n[');
    return idx === -1 ? null : { commands: snippet.slice(0, idx), conf: snippet.slice(idx + 2) };
  })();
  // Same sync as the upload card: runs when envTargets actually arrive, not
  // inside load() where envTargets is still stale.
  $: if (!envTargets.some((t) => t.suite === snippetTarget)) {
    snippetTarget = envTargets[0]?.suite ?? '';
  }

  interface RepoDetail extends Repo {
    yourRole: string;
    activeKey: ActiveKey | null;
  }

  async function load() {
    const query = search ? `?q=${encodeURIComponent(search)}` : '';
    const repo = await api<RepoDetail>(`/api/v1/repos/${repoName}`, undefined, 'LOAD_FAILED');
    if (!repo) return;
    const pkgs = await apiPage<Package[]>(
      `/api/v1/repos/${repoName}/${activeEnv}/packages${query}`,
      undefined,
      'LOAD_FAILED',
    );
    repoType = repo.type;
    repoId = repo.id;
    repoCreated = repo.createdAt;
    envs = repo.envs;
    branchMode = repo.branchMode ?? 'env';
    savedBranchMode = branchMode;
    yourRole = repo.yourRole ?? 'viewer';
    allUsers = repo.allUsers === true;
    activeKey = repo.activeKey ?? null;
    packages = pkgs?.data ?? [];
    pkgCount = pkgs?.pagination.total ?? packages.length;
    // repoType/snippetTarget are known now, so the snippet matches the env.
    snippet = await loadSnippet();
  }

  async function loadSnippet(): Promise<string> {
    const suffix = usesTargets(repoType) && snippetTarget ? `?target=${encodeURIComponent(snippetTarget)}` : '';
    const data = await api<string>(
      `/api/v1/repos/${repoName}/${activeEnv}/setup-snippet${suffix}`,
      undefined,
      'LOAD_FAILED',
    );
    return data ?? '';
  }

  async function reloadSnippet() {
    snippet = await loadSnippet();
  }

  function switchEnv(name: string) {
    activeEnv = name;
    search = '';
    clearTimeout(searchTimer);
    snippetTarget = '';
    void load();
  }

  function onSearchInput() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void load(), 250);
  }

  async function renameEnv(oldName: string) {
    const next = prompt(`Rename environment "${oldName}" to:`, oldName);
    if (!next || next === oldName) return;
    const data = await api(
      `/api/v1/repos/${repoName}/envs/${oldName}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: next }),
      },
      'RENAME_FAILED',
    );
    if (data === null) return;
    if (oldName === activeEnv) activeEnv = next;
    showNotice(`Environment renamed to "${next}".`);
    await load();
  }

  async function deleteEnv(name: string) {
    if (!confirm(`Delete environment "${name}"? Its packages and metadata are gone for good.`)) return;
    const data = await api(
      `/api/v1/repos/${repoName}/envs/${name}`,
      { method: 'DELETE' },
      'DELETE_ENV_FAILED',
    );
    if (data === null) return;
    if (activeEnv === name) {
      activeEnv = envs.find((env) => env.name !== name)?.name ?? activeEnv;
    }
    showNotice(`Environment "${name}" deleted.`);
    await load();
  }

  async function deleteRepo() {
    if (!confirm(`Delete repository "${repoName}"? All its environments, packages and keys are gone for good.`)) return;
    const data = await api(`/api/v1/repos/${repoName}`, { method: 'DELETE' }, 'DELETE_FAILED');
    if (data === null) return;
    showNotice(`Repository "${repoName}" deleted.`);
    goto(resolve('/'));
  }

  async function createEnv() {
    const name = newEnvName.trim();
    if (!name) return;
    const data = await api<{ id: string; name: string }>(
      `/api/v1/repos/${repoName}/envs`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      },
      'CREATE_ENV_FAILED',
    );
    if (!data) return;
    showNewEnv = false;
    newEnvName = '';
    activeEnv = name;
    await load();
  }

  async function deletePkg(filename: string) {
    const data = await api(
      `/api/v1/repos/${repoName}/${activeEnv}/packages/${encodeURIComponent(filename)}`,
      { method: 'DELETE' },
      'DELETE_FAILED',
    );
    if (data === null) return;
    await load();
  }

  function onUploaded() {
    activeTab = 'jobs';
    void load();
  }

  async function copyText(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      copied[id] = true;
      setTimeout(() => (copied[id] = false), 2000);
    } catch {
      showError('COPY_FAILED', 'Could not copy snippet to clipboard');
    }
  }

  onMount(() => {
    loadDistros();
    void load();
  });
</script>

<div class="container">
  <div class="d-flex flex-wrap align-items-center justify-content-between gap-3 mb-3">
    <div class="d-flex align-items-center gap-2">
      <DistroLogoBox type={repoType} />
      <h1 class="mb-0">{repoName}</h1>
      {#if keyBadge}
        <span class="badge {keyBadge.cls}" title={activeKey?.fingerprint}>{keyBadge.text}</span>
      {/if}
    </div>
  </div>

  <ul class="nav nav-pills mb-3 align-items-center">
    {#each envs as env}
      <li class="nav-item">
        <button
          class="nav-link"
          class:active={env.name === activeEnv}
          aria-current={env.name === activeEnv ? 'true' : undefined}
          on:click={() => switchEnv(env.name)}
        >
          {env.name}
        </button>
      </li>
    {/each}
    {#if showNewEnv}
      <li class="nav-item ms-2">
        <form class="d-flex gap-1" on:submit|preventDefault={createEnv}>
          <input
            class="form-control form-control-sm"
            style="width: 9rem;"
            placeholder="env name"
            bind:value={newEnvName}
          />
          <button class="btn btn-sm btn-primary" type="submit">Add</button>
          <button class="btn btn-sm btn-outline-secondary" type="button" on:click={() => (showNewEnv = false)}>
            Cancel
          </button>
        </form>
      </li>
    {:else}
      <li class="nav-item ms-2">
        <button class="btn btn-sm btn-outline-secondary" on:click={() => (showNewEnv = true)}>
          <i class="bi bi-plus-lg"></i> New env
        </button>
      </li>
    {/if}
  </ul>

  <ul class="nav nav-tabs mb-3">
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'packages'} aria-current={activeTab === 'packages' ? 'true' : undefined} on:click={() => (activeTab = 'packages')}>
        Packages {#if pkgCount}<span class="badge text-bg-secondary ms-1">{pkgCount}</span>{/if}
      </button>
    </li>
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'promote'} aria-current={activeTab === 'promote' ? 'true' : undefined} on:click={() => (activeTab = 'promote')}>Promote</button>
    </li>
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'jobs'} aria-current={activeTab === 'jobs' ? 'true' : undefined} on:click={() => (activeTab = 'jobs')}>Jobs</button>
    </li>
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'setup'} aria-current={activeTab === 'setup' ? 'true' : undefined} on:click={() => (activeTab = 'setup')}>Setup</button>
    </li>
    {#if yourRole === 'admin' || yourRole === 'maintainer'}
      <li class="nav-item ms-auto">
        <button class="nav-link text-body-secondary" class:active={activeTab === 'settings'} aria-current={activeTab === 'settings' ? 'true' : undefined} on:click={() => (activeTab = 'settings')}>
          <i class="bi bi-gear"></i> Settings
        </button>
      </li>
    {/if}
  </ul>

  {#if activeTab === 'packages'}
    <UploadCard
      {repoName}
      repoType={repoType}
      env={activeEnv}
      targets={envTargets}
      on:uploaded={onUploaded}
    />

    <div class="card shadow-sm">
      <div class="card-body">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
          <h5 class="card-title mb-0">Packages in {activeEnv}</h5>
          <input
            class="form-control form-control-sm w-auto ms-auto"
            type="search"
            placeholder="Filter by filename…"
            aria-label="Filter packages by filename"
            bind:value={search}
            on:input={onSearchInput}
          />
        </div>
        {#if packages.length > 0}
          <div class="table-responsive">
            <table class="table table-striped table-hover align-middle">
              <thead>
                <tr>
                  <th>Filename</th>
                  <th>Version</th>
                  <th>Arch</th>
                  {#if usesTargets(repoType)}<th>Target</th>{/if}
                  <th>Size</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {#each packages as pkg}
                  <tr>
                    <td class="text-break">{pkg.filename}</td>
                    <td>{pkg.version ?? '—'}</td>
                    <td>{pkg.arch ?? '—'}</td>
                    {#if usesTargets(repoType)}<td>{pkg.targetSuite ?? '—'}</td>{/if}
                    <td>{formatBytes(pkg.size)}</td>
                    <td>
                      <span class="badge" class:text-bg-success={pkg.status === 'ready'} class:text-bg-warning={pkg.status !== 'ready'}>{pkg.status}</span>
                    </td>
                    <td>
                      <button class="btn btn-sm btn-outline-danger" aria-label="Delete package" on:click={() => deletePkg(pkg.filename)}>
                        <i class="bi bi-trash"></i>
                      </button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p class="text-body-secondary mb-0">
            {search ? 'No packages match the filter.' : 'No packages uploaded yet.'}
          </p>
        {/if}
      </div>
    </div>
  {/if}

  {#if activeTab === 'promote'}
    {#key activeEnv}
      <PromotePanel {repoName} repoType={repoType} sourceEnv={activeEnv} {envs} />
    {/key}
  {/if}

  {#if activeTab === 'jobs'}
    <JobsPanel {repoName} env={activeEnv} canRebuild={yourRole === 'admin' || yourRole === 'maintainer'} />
  {/if}

  {#if activeTab === 'setup'}
    <div class="card shadow-sm">
      <div class="card-body">
        <h5 class="card-title">Setup</h5>
        {#if usesTargets(repoType) && envTargets.length > 1}
          <div class="mb-3">
            <label for="snippet-target" class="form-label small">Distribution target</label>
            <select
              id="snippet-target"
              class="form-select form-select-sm w-auto"
              bind:value={snippetTarget}
              on:change={() => void reloadSnippet()}
            >
              {#each envTargets as target (target.id)}
                <option value={target.suite}>
                  {target.suite === '' ? `${activeEnv} (repo root)` : target.suite}
                  {target.label && target.label !== target.suite ? ` — ${target.label}` : ''}
                </option>
              {/each}
            </select>
          </div>
        {/if}
        {#if repoType === 'flatpak'}
          <p class="text-body-secondary">Run these commands on the client to add the remote:</p>
        {:else if repoType === 'deb'}
          <p class="text-body-secondary">Run these commands on the client to add the apt repository:</p>
        {:else if repoType === 'rpm'}
          <p class="text-body-secondary">Run these commands on the client to add the dnf repository:</p>
        {:else if pacmanSnippetParts}
          <p class="text-body-secondary">Run these commands on the client to import the signing key:</p>
        {/if}
        {#if repoType === 'pacman' && pacmanSnippetParts}
          <div class="position-relative mb-3">
            <button
              class="btn btn-sm btn-outline-secondary position-absolute top-0 end-0 m-2"
              on:click={() => copyText(pacmanSnippetParts.commands, 'pacman-commands')}
            >
              {#if copied['pacman-commands']}
                <i class="bi bi-check-lg"></i> Copied
              {:else}
                <i class="bi bi-clipboard"></i> Copy
              {/if}
            </button>
            <pre class="p-3 rounded bg-body-tertiary border"><code>{pacmanSnippetParts.commands}</code></pre>
          </div>
          <p class="text-body-secondary">Add this block to <code>/etc/pacman.conf</code>:</p>
          <div class="position-relative">
            <button
              class="btn btn-sm btn-outline-secondary position-absolute top-0 end-0 m-2"
              on:click={() => copyText(pacmanSnippetParts.conf, 'pacman-conf')}
            >
              {#if copied['pacman-conf']}
                <i class="bi bi-check-lg"></i> Copied
              {:else}
                <i class="bi bi-clipboard"></i> Copy
              {/if}
            </button>
            <pre class="p-3 rounded bg-body-tertiary border"><code>{pacmanSnippetParts.conf}</code></pre>
          </div>
        {:else if snippet}
          <div class="position-relative">
            <button class="btn btn-sm btn-outline-secondary position-absolute top-0 end-0 m-2" on:click={() => copyText(snippet, 'snippet')}>
              {#if copied['snippet']}
                <i class="bi bi-check-lg"></i> Copied
              {:else}
                <i class="bi bi-clipboard"></i> Copy
              {/if}
            </button>
            <pre class="p-3 rounded bg-body-tertiary border"><code>{snippet}</code></pre>
          </div>
        {:else}
          <p class="text-body-secondary mb-0">Loading setup snippet…</p>
        {/if}
      </div>
    </div>
  {/if}

  {#if activeTab === 'settings' && (yourRole === 'admin' || yourRole === 'maintainer')}
    <RepoSettingsPanel
      {repoName}
      repoType={repoType}
      {envs}
      {activeEnv}
      {yourRole}
      {activeKey}
      bind:branchMode
      {savedBranchMode}
      bind:allUsers
      on:changed={() => void load()}
    />

    <div class="card shadow-sm mb-4">
      <div class="card-body">
        <h5 class="card-title">Details <span class="text-body-secondary small">— {activeEnv}</span></h5>
        <dl class="row mb-0">
          <dt class="col-sm-3">Repository UUID</dt>
          <dd class="col-sm-9 text-break"><code>{repoId || '—'}</code></dd>
          <dt class="col-sm-3">Environment UUID</dt>
          <dd class="col-sm-9 text-break"><code>{activeEnvRow?.id ?? '—'}</code></dd>
          <dt class="col-sm-3">Storage path</dt>
          <dd class="col-sm-9">
            <code class="text-break">repos/{repoId}/{activeEnvRow?.id ?? ''}</code>
            <div class="small text-body-secondary">inside the packratter data directory</div>
          </dd>
          <dt class="col-sm-3">Type</dt>
          <dd class="col-sm-9">{repoType}</dd>
          <dt class="col-sm-3">Created</dt>
          <dd class="col-sm-9">{repoCreated ? formatDate(repoCreated) : '—'}</dd>
        </dl>
      </div>
    </div>

    <div class="card border-danger">
      <div class="card-body">
        <h5 class="card-title text-danger">Danger zone</h5>

        <h6 class="card-subtitle mb-1">Environment: {activeEnv}</h6>
        <p class="small text-body-secondary mb-2">
          The environment name is part of every client URL ({repoName}/{activeEnv}) and of the
          flatpak package branches; renaming it requires clients to be reconfigured.
          Deleting it removes the environment and all its packages permanently.
        </p>
        <div class="d-flex gap-2 mb-4">
          <button type="button" class="btn btn-sm btn-outline-secondary" on:click={() => renameEnv(activeEnv)}>
            <i class="bi bi-pencil me-1"></i>Rename
          </button>
          <button
            type="button"
            class="btn btn-sm btn-outline-danger"
            disabled={envs.length === 1}
            title={envs.length === 1 ? 'the last environment cannot be deleted' : undefined}
            on:click={() => void deleteEnv(activeEnv)}
          >
            <i class="bi bi-trash me-1"></i>Delete
          </button>
        </div>

        {#if yourRole === 'admin'}
          <h6 class="card-subtitle mb-1">Repository: {repoName}</h6>
          <p class="small text-body-secondary mb-2">
            Deleting the repository removes every environment, package and GPG key permanently.
            Blocked while rebuild jobs are running.
          </p>
          <button type="button" class="btn btn-sm btn-danger" on:click={() => void deleteRepo()}>
            <i class="bi bi-trash me-1"></i>Delete repository
          </button>
        {/if}
      </div>
    </div>
  {/if}
</div>
