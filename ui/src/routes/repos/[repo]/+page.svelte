<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { handleApiError } from '$lib/api.js';
  import { showError } from '$lib/errorStore.js';
  import { showNotice } from '$lib/noticeStore.js';
  import { user } from '$lib/userStore.js';
  import { formatBytes, formatDate } from '$lib/format.js';
  import { distros, loadDistros, type DistroPreset } from '$lib/distroStore.js';
  import ArchEditor from '$lib/ArchEditor.svelte';
  import DistroLogoBox from '$lib/DistroLogoBox.svelte';
  import JobsPanel from '$lib/JobsPanel.svelte';
  import PromotePanel from '$lib/PromotePanel.svelte';

  interface Target {
    id: string;
    suite: string;
    codename: string;
    label: string;
    arches: string[];
  }

  interface Env {
    id: string;
    name: string;
    archs: string | null;
    targets: Target[];
  }

  interface Package {
    filename: string;
    version: string;
    arch: string;
    size: number;
    status: string;
    createdAt: number;
    targetSuite: string | null;
  }

  interface Member {
    login: string;
    displayName: string | null;
    role: string;
  }

  interface ActiveKey {
    fingerprint: string;
    label: string;
    expiresAt: number | null;
    status: string;
  }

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
  let savingBranchMode = false;
  let yourRole = 'viewer';
  let allUsers = false;
  let members: Member[] = [];
  let newMemberLogin = '';
  let newMemberRole = 'viewer';
  let file: FileList | null = null;
  let uploading = false;
  let message = '';
  let snippet = '';
  let snippetCopied = false;
  let activeTab = 'packages';
  let showNewEnv = false;
  let newEnvName = '';
  let uploadTarget = '';
  let snippetTarget = '';
  let activeKey: ActiveKey | null = null;
  let archDrafts: Record<string, string[]> = {};
  let envArchsDraft: string[] = [];
  let newTargetPreset = '';
  let newTargetSuite = '';
  let newTargetLabel = '';
  let newTargetArches: string[] = [];

  $: usesTargets = repoType === 'deb' || repoType === 'rpm';
  $: envTargets = envs.find((e) => e.name === activeEnv)?.targets ?? [];
  $: presets = $distros ? (repoType === 'rpm' ? $distros.rpm : $distros.deb) : [];
  $: knownArches = $distros?.arches[repoType] ?? [];
  $: keyBadge =
    activeKey === null
      ? null
      : activeKey.status === 'expired'
        ? { class: 'text-bg-danger', text: 'signing key expired' }
        : activeKey.status === 'expiring'
          ? {
              class: 'text-bg-warning',
              text: `key expires ${formatDate(activeKey.expiresAt)}`,
            }
          : null;

  async function load() {
    const query = search ? `?q=${encodeURIComponent(search)}` : '';
    const [repoRes, pkgRes] = await Promise.all([
      fetch(`/api/v1/repos/${repoName}`),
      fetch(`/api/v1/repos/${repoName}/${activeEnv}/packages${query}`),
    ]);
    const repoJson = await repoRes.json();
    const pkgJson = await pkgRes.json();
    if (!repoJson.success) throw new Error(repoJson.error?.message ?? 'repo load failed');
    if (!pkgJson.success) throw new Error(pkgJson.error?.message ?? 'package load failed');
    repoType = repoJson.data.type;
    envs = repoJson.data.envs;
    branchMode = repoJson.data.branchMode ?? 'env';
    savedBranchMode = branchMode;
    yourRole = repoJson.data.yourRole ?? 'viewer';
    allUsers = repoJson.data.allUsers === true;
    activeKey = repoJson.data.activeKey ?? null;
    packages = pkgJson.data;
    pkgCount = pkgJson.pagination?.total ?? packages.length;
    const targets = envs.find((e) => e.name === activeEnv)?.targets ?? [];
    archDrafts = Object.fromEntries(targets.map((t) => [t.id, [...t.arches]]));
    envArchsDraft = envs.find((e) => e.name === activeEnv)?.archs?.split(',').filter(Boolean) ?? [];
    if (!targets.some((t) => t.suite === uploadTarget)) {
      uploadTarget = targets[0]?.suite ?? '';
    }
    if (!targets.some((t) => t.suite === snippetTarget)) {
      snippetTarget = targets[0]?.suite ?? '';
    }
    // repoType/snippetTarget are known now, so the snippet matches the env.
    snippet = await snippetText(await fetchSnippet());
    await loadMembers();
  }

  function fetchSnippet(): Promise<Response> {
    const suffix = usesTargets && snippetTarget ? `?target=${encodeURIComponent(snippetTarget)}` : '';
    return fetch(`/api/v1/repos/${repoName}/${activeEnv}/setup-snippet${suffix}`);
  }

  async function snippetText(res: Response): Promise<string> {
    const json = await res.json();
    return json.success ? json.data : '';
  }

  async function reloadSnippet() {
    snippet = await snippetText(await fetchSnippet());
  }

  // Silently empty for non-admins: the members API is admin-only and the card
  // that shows the list is too.
  async function loadMembers() {
    const res = await fetch(`/api/v1/repos/${repoName}/members`);
    const json = await res.json();
    members = json.success ? json.data : [];
  }

  async function addMember() {
    const res = await fetch(`/api/v1/repos/${repoName}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: newMemberLogin.trim(), role: newMemberRole }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('MEMBER_REJECTED', json);
      return;
    }
    newMemberLogin = '';
    showNotice('Access granted.');
    await loadMembers();
  }

  async function setMemberRole(member: Member, role: string) {
    const res = await fetch(`/api/v1/repos/${repoName}/members/${member.login}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('MEMBER_REJECTED', json);
      await loadMembers();
    }
  }

  async function removeMember(member: Member) {
    if (!confirm(`Remove access of "${member.login}" from ${repoName}?`)) return;
    const res = await fetch(`/api/v1/repos/${repoName}/members/${member.login}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      handleApiError('MEMBER_REJECTED', await res.json());
    }
    await loadMembers();
  }

  async function saveAllUsers(checked: boolean) {
    const res = await fetch(`/api/v1/repos/${repoName}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allUsers: checked }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('PATCH_REPO_FAILED', json);
      allUsers = !checked;
    }
  }

  function switchEnv(name: string) {
    activeEnv = name;
    message = '';
    search = '';
    clearTimeout(searchTimer);
    uploadTarget = '';
    snippetTarget = '';
    load().catch((e) => showError('LOAD_FAILED', String(e)));
  }

  function onSearchInput() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(
      () => load().catch((e) => showError('LOAD_FAILED', String(e))),
      250,
    );
  }

  async function saveBranchMode() {
    savingBranchMode = true;
    try {
      const res = await fetch(`/api/v1/repos/${repoName}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchMode }),
      });
      const json = await res.json();
      if (!json.success) {
        handleApiError('PATCH_REPO_FAILED', json);
        return;
      }
      showNotice('Flatpak branch naming updated; new uploads use the selected setting.');
      await load();
    } finally {
      savingBranchMode = false;
    }
  }

  async function renameEnv(oldName: string) {
    const next = prompt(`Rename environment "${oldName}" to:`, oldName);
    if (!next || next === oldName) return;
    const res = await fetch(`/api/v1/repos/${repoName}/envs/${oldName}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: next }),
    });
    if (!res.ok) {
      handleApiError('RENAME_FAILED', await res.json());
      return;
    }
    if (oldName === activeEnv) activeEnv = next;
    showNotice(`Environment renamed to "${next}".`);
    await load();
  }

  async function deleteEnv(name: string) {
    if (!confirm(`Delete environment "${name}"? Its packages and metadata are gone for good.`)) return;
    const res = await fetch(`/api/v1/repos/${repoName}/envs/${name}`, { method: 'DELETE' });
    if (!res.ok) {
      handleApiError('DELETE_ENV_FAILED', await res.json());
      return;
    }
    if (activeEnv === name) {
      const remaining = envs.find((env) => env.name !== name);
      activeEnv = remaining?.name ?? activeEnv;
    }
    showNotice(`Environment "${name}" deleted.`);
    await load();
  }

  async function deleteRepo() {
    if (!confirm(`Delete repository "${repoName}"? All its environments, packages and keys are gone for good.`)) return;
    const res = await fetch(`/api/v1/repos/${repoName}`, { method: 'DELETE' });
    if (!res.ok) {
      handleApiError('DELETE_FAILED', await res.json());
      return;
    }
    showNotice(`Repository "${repoName}" deleted.`);
    goto(resolve('/'));
  }

  async function createEnv() {    const name = newEnvName.trim();
    if (!name) return;
    const res = await fetch(`/api/v1/repos/${repoName}/envs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('CREATE_ENV_FAILED', json);
      return;
    }
    showNewEnv = false;
    newEnvName = '';
    activeEnv = name;
    await load();
  }

  function newTargetPayload(): Record<string, unknown> {
    if (newTargetPreset === '__custom') {
      const suite = newTargetSuite.trim().toLowerCase();
      return {
        suite,
        codename: suite,
        label: newTargetLabel.trim() || suite,
        arches: [...newTargetArches],
      };
    }
    const preset = presets.find((p) => p.id === newTargetPreset);
    if (preset) {
      // explicit arches override the preset defaults
      return newTargetArches.length
        ? { preset: preset.id, arches: [...newTargetArches] }
        : { preset: preset.id };
    }
    return {};
  }

  function resetNewTargetForm() {
    newTargetPreset = '';
    newTargetSuite = '';
    newTargetLabel = '';
    newTargetArches = [];
  }

  async function addTarget() {
    const payload = newTargetPayload();
    if (!('preset' in payload) && !('suite' in payload)) return;
    const res = await fetch(`/api/v1/repos/${repoName}/envs/${activeEnv}/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('CREATE_TARGET_FAILED', json);
      return;
    }
    resetNewTargetForm();
    showNotice(`Target "${json.data.suite}" added to ${activeEnv}.`);
    await load();
  }

  async function addTargetToAllEnvs() {
    const payload = newTargetPayload();
    if (!('preset' in payload) && !('suite' in payload)) return;
    const res = await fetch(`/api/v1/repos/${repoName}/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('CREATE_TARGET_FAILED', json);
      return;
    }
    resetNewTargetForm();
    showNotice(`Target added to ${json.data.created} environment(s).`);
    await load();
  }

  async function saveTargetArches(target: Target) {
    const res = await fetch(
      `/api/v1/repos/${repoName}/envs/${activeEnv}/targets/${target.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ arches: archDrafts[target.id] ?? [] }),
      },
    );
    const json = await res.json();
    if (!json.success) {
      handleApiError('PATCH_TARGET_FAILED', json);
      return;
    }
    showNotice(`Architectures for "${target.suite}" updated.`);
  }

  async function deleteTarget(target: Target) {
    if (
      !confirm(
        `Delete target "${target.suite}" from ${activeEnv}? Its metadata is removed on the next rebuild.`,
      )
    )
      return;
    const res = await fetch(
      `/api/v1/repos/${repoName}/envs/${activeEnv}/targets/${target.id}`,
      { method: 'DELETE' },
    );
    const json = await res.json();
    if (!json.success) {
      handleApiError('DELETE_TARGET_FAILED', json);
      return;
    }
    showNotice(`Target "${target.suite}" deleted; rebuild job ${json.data.jobId}.`);
    await load();
  }

  async function saveEnvArchs() {
    const res = await fetch(`/api/v1/repos/${repoName}/envs/${activeEnv}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archs: envArchsDraft.length ? envArchsDraft : null }),
    });
    const json = await res.json();
    if (!json.success) {
      handleApiError('PATCH_ENV_FAILED', json);
      return;
    }
    showNotice('Architecture allowlist updated.');
  }

  async function upload() {
    if (!file || file.length === 0) return;
    uploading = true;
    message = '';
    try {
      const targetParam =
        usesTargets && uploadTarget ? `?target=${encodeURIComponent(uploadTarget)}` : '';
      const res = await fetch(
        `/api/v1/repos/${repoName}/${activeEnv}/packages${targetParam}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file[0],
        },
      );
      const json = await res.json();
      if (!json.success) {
        handleApiError('UPLOAD_FAILED', json);
        return;
      }
      message = `Uploaded ${json.data.filename}; job ${json.data.jobId}`;
      activeTab = 'jobs';
      await load();
    } catch (e) {
      showError('UPLOAD_FAILED', String(e));
    } finally {
      uploading = false;
      file = null;
    }
  }

  async function deletePkg(filename: string) {
    const res = await fetch(
      `/api/v1/repos/${repoName}/${activeEnv}/packages/${encodeURIComponent(filename)}`,
      {
        method: 'DELETE',
      },
    );
    const json = await res.json();
    if (!json.success) {
      handleApiError('DELETE_FAILED', json);
      return;
    }
    await load();
  }

  async function copySnippet() {
    try {
      await navigator.clipboard.writeText(snippet);
      snippetCopied = true;
      setTimeout(() => (snippetCopied = false), 2000);
    } catch {
      showError('COPY_FAILED', 'Could not copy snippet to clipboard');
    }
  }

  onMount(() => {
    loadDistros();
    load().catch((e) => showError('LOAD_FAILED', String(e)));
  });
</script>

<div class="container">
  <div class="d-flex flex-wrap align-items-center justify-content-between gap-3 mb-3">
    <div class="d-flex align-items-center gap-2">
      <DistroLogoBox type={repoType} />
      <h1 class="mb-0">{repoName}</h1>
      {#if keyBadge}
        <span class="badge {keyBadge.class}" title={activeKey?.fingerprint}>{keyBadge.text}</span>
      {/if}
    </div>
  </div>

  <ul class="nav nav-pills mb-3 align-items-center">
    {#each envs as env}
      <li class="nav-item">
        <button
          class="nav-link"
          class:active={env.name === activeEnv}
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
      <button class="nav-link" class:active={activeTab === 'packages'} on:click={() => (activeTab = 'packages')}>
        Packages {#if pkgCount}<span class="badge text-bg-secondary ms-1">{pkgCount}</span>{/if}
      </button>
    </li>
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'promote'} on:click={() => (activeTab = 'promote')}>Promote</button>
    </li>
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'jobs'} on:click={() => (activeTab = 'jobs')}>Jobs</button>
    </li>
    <li class="nav-item">
      <button class="nav-link" class:active={activeTab === 'setup'} on:click={() => (activeTab = 'setup')}>Setup</button>
    </li>
    {#if yourRole === 'admin' || yourRole === 'maintainer'}
      <li class="nav-item ms-auto">
        <button class="nav-link text-body-secondary" class:active={activeTab === 'settings'} on:click={() => (activeTab = 'settings')}>
          <i class="bi bi-gear"></i> Settings
        </button>
      </li>
    {/if}
  </ul>

  {#if activeTab === 'packages'}
    <div class="card shadow-sm mb-4">
      <div class="card-body">
        <h5 class="card-title">Upload package</h5>
        {#if repoType === 'flatpak'}
          <p class="text-body-secondary">Select a <code>.flatpak</code> bundle.</p>
          <div class="mb-3">
            <input
              class="form-control"
              type="file"
              accept=".flatpak"
              bind:files={file}
            />
          </div>
        {:else if repoType === 'deb'}
          <p class="text-body-secondary">Select a <code>.deb</code> package.</p>
          <div class="mb-3">
            <input
              class="form-control"
              type="file"
              accept=".deb"
              bind:files={file}
            />
          </div>
        {:else if repoType === 'rpm'}
          <p class="text-body-secondary">Select an <code>.rpm</code> package.</p>
          <div class="mb-3">
            <input
              class="form-control"
              type="file"
              accept=".rpm"
              bind:files={file}
            />
          </div>
        {:else}
          <p class="text-body-secondary">Select a <code>.pkg.tar.zst</code> or <code>.pkg.tar.xz</code> file.</p>
          <div class="mb-3">
            <input
              class="form-control"
              type="file"
              accept=".pkg.tar.zst,.pkg.tar.xz"
              bind:files={file}
            />
          </div>
        {/if}
        {#if usesTargets}
          {#if envTargets.length === 0}
            <div class="alert alert-warning py-2 small">
              This environment has no distribution targets — add one in Settings before uploading.
            </div>
          {:else}
            <div class="mb-3">
              <label for="upload-target" class="form-label small">Distribution target</label>
              <select id="upload-target" class="form-select form-select-sm w-auto" bind:value={uploadTarget}>
                {#each envTargets as target (target.id)}
                  <option value={target.suite}>
                    {target.suite === '' ? `${activeEnv} (repo root)` : target.suite}
                    {target.label && target.label !== target.suite ? `— ${target.label}` : ''}
                  </option>
                {/each}
              </select>
            </div>
          {/if}
        {/if}
        <button class="btn btn-primary" on:click={upload} disabled={uploading || !file || (usesTargets && envTargets.length === 0)}>
          {#if uploading}
            <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
            Uploading…
          {:else}
            Upload
          {/if}
        </button>
        {#if message}
          <div class="alert alert-success mt-3 mb-0">{message}</div>
        {/if}
      </div>
    </div>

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
                  {#if usesTargets}<th>Target</th>{/if}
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
                    {#if usesTargets}<td>{pkg.targetSuite ?? '—'}</td>{/if}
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
    <JobsPanel {repoName} />
  {/if}

  {#if activeTab === 'setup'}
    <div class="card shadow-sm">
      <div class="card-body">
        <h5 class="card-title">Setup</h5>
        {#if usesTargets && envTargets.length > 1}
          <div class="mb-3">
            <label for="snippet-target" class="form-label small">Distribution target</label>
            <select
              id="snippet-target"
              class="form-select form-select-sm w-auto"
              bind:value={snippetTarget}
              on:change={() => void reloadSnippet()}
            >
              {#each envTargets as target (target.id)}
                <option value={target.suite}>{target.suite === '' ? `${activeEnv} (repo root)` : target.suite}</option>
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
        {:else}
          <p class="text-body-secondary">Add this block to <code>/etc/pacman.conf</code>:</p>
        {/if}
        {#if snippet}
          <div class="position-relative">
            <button class="btn btn-sm btn-outline-secondary position-absolute top-0 end-0 m-2" on:click={copySnippet}>
              {#if snippetCopied}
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

  {#if activeTab === 'settings'}
    {#if yourRole === 'admin' || yourRole === 'maintainer'}
      {#if usesTargets}
        <div class="card shadow-sm mb-4">
          <div class="card-body">
            <h5 class="card-title">Distribution targets <span class="text-body-secondary small">— {activeEnv}</span></h5>
            <p class="small text-body-secondary mb-2">
              Each target is a separate APT suite / rpm directory with its own package pool.
              Existing client configurations keep working for unchanged suites.
            </p>
            <table class="table table-sm align-middle mb-3">
              <thead>
                <tr>
                  <th class="small text-body-secondary">Suite</th>
                  <th class="small text-body-secondary">Label</th>
                  <th class="small text-body-secondary">Architectures</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {#each envTargets as target (target.id)}
                  <tr>
                    <td><code>{target.suite === '' ? '(repo root)' : target.suite}</code></td>
                    <td class="small">{target.label}</td>
                    <td style="min-width: 16rem;">
                      <div class="d-flex flex-column gap-1">
                        <ArchEditor known={knownArches} bind:value={archDrafts[target.id]} />
                        <div>
                          <button
                            class="btn btn-sm btn-outline-secondary"
                            type="button"
                            on:click={() => void saveTargetArches(target)}
                          >Save</button>
                        </div>
                      </div>
                    </td>
                    <td class="text-end">
                      <button
                        class="btn btn-sm btn-outline-danger"
                        type="button"
                        aria-label={`Delete target ${target.suite}`}
                        on:click={() => void deleteTarget(target)}
                      ><i class="bi bi-trash"></i></button>
                    </td>
                  </tr>
                {:else}
                  <tr><td colspan="4" class="small text-body-secondary">No targets yet — add one to enable uploads.</td></tr>
                {/each}
              </tbody>
            </table>
            <div class="d-flex flex-wrap gap-2 align-items-end mb-2">
              <div>
                <label for="new-target-preset" class="form-label small mb-1">Add target</label>
                <select id="new-target-preset" class="form-select form-select-sm" style="width: 16rem;" bind:value={newTargetPreset}>
                  <option value="">Choose a preset…</option>
                  {#each presets as preset (preset.id)}
                    <option value={preset.id}>{preset.label}</option>
                  {/each}
                  <option value="__custom">Custom…</option>
                </select>
              </div>
              {#if newTargetPreset}
                {#if newTargetPreset === '__custom'}
                  <input class="form-control form-control-sm" style="width: 9rem;" placeholder="suite" bind:value={newTargetSuite} />
                  <input class="form-control form-control-sm" style="width: 10rem;" placeholder="label (optional)" bind:value={newTargetLabel} />
                {/if}
                <ArchEditor known={knownArches} bind:value={newTargetArches} />
                <button class="btn btn-sm btn-primary" type="button" on:click={() => void addTarget()}>Add to {activeEnv}</button>
                <button class="btn btn-sm btn-outline-secondary" type="button" on:click={() => void addTargetToAllEnvs()} title="Adds the target to every environment that does not have it yet">
                  Add to all environments
                </button>
              {/if}
            </div>
          </div>
        </div>
      {:else}
        <div class="card shadow-sm mb-4">
          <div class="card-body">
            <h5 class="card-title">Architectures <span class="text-body-secondary small">— {activeEnv}</span></h5>
            <ArchEditor known={knownArches} bind:value={envArchsDraft} />
            <div class="d-flex align-items-center gap-2 mt-2">
              <button class="btn btn-sm btn-primary" type="button" on:click={() => void saveEnvArchs()}>Save</button>
              <p class="small text-body-secondary mb-0">
                Nothing selected allows every architecture; "any" packages are always accepted.
              </p>
            </div>
          </div>
        </div>
      {/if}
    {/if}
    {#if yourRole === 'admin' && repoType === 'flatpak'}
      <div class="card shadow-sm mb-4">
        <div class="card-body">
          <h5 class="card-title">Flatpak branch naming</h5>
          <select class="form-select w-auto" bind:value={branchMode} disabled={savingBranchMode} aria-label="Flatpak branch naming">
            <option value="env">Name branches after the environment</option>
            <option value="bundle">Keep the bundle's original branch</option>
          </select>
          <p class="small text-body-secondary mt-2 mb-2">
            Packages already in the repo keep their current branch; after switching, the same app
            can appear under two branch names until the old packages are re-uploaded or removed.
          </p>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            disabled={savingBranchMode || branchMode === savedBranchMode}
            on:click={() => void saveBranchMode()}
          >
            Save
          </button>
        </div>
      </div>
    {/if}
    {#if yourRole === 'admin'}
      <div class="card shadow-sm mb-4">
        <div class="card-body">
          <h5 class="card-title">Access</h5>
          <p class="small text-body-secondary mb-2">
            Maintainers publish packages and manage environments; viewers can only browse.
            Admins always have full access.
          </p>
          <div class="form-check mb-3">
            <input
              id="all-users"
              class="form-check-input"
              type="checkbox"
              checked={allUsers}
              on:change={(e) => void saveAllUsers(e.currentTarget.checked)}
            />
            <label for="all-users" class="form-check-label small">Readable by all signed-in users</label>
            <div class="form-text small">
              Anyone with an account can browse this repository and its packages without a
              grant; publishing still requires a maintainer grant.
            </div>
          </div>
          <table class="table table-sm align-middle mb-2">
            <thead>
              <tr>
                <th class="small text-body-secondary">Login</th>
                <th class="small text-body-secondary">Role</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each members as member (member.login)}
                <tr>
                  <td>
                    {member.login}
                    {#if member.displayName}<span class="small text-body-secondary ms-1">{member.displayName}</span>{/if}
                  </td>
                  <td>
                    <select
                      class="form-select form-select-sm w-auto"
                      value={member.role}
                      on:change={(e) =>
                        void setMemberRole(member, (e.currentTarget as HTMLSelectElement).value)}
                    >
                      <option value="viewer">viewer</option>
                      <option value="maintainer">maintainer</option>
                    </select>
                  </td>
                  <td class="text-end">
                    <button
                      type="button"
                      class="btn btn-sm btn-outline-danger"
                      on:click={() => void removeMember(member)}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              {:else}
                <tr><td colspan="3" class="small text-body-secondary">Nobody granted yet.</td></tr>
              {/each}
            </tbody>
          </table>
          <form
            class="d-flex flex-wrap gap-2 align-items-center"
            on:submit={(e) => {
              e.preventDefault();
              void addMember();
            }}
          >
            <input
              class="form-control form-control-sm w-auto"
              placeholder="login"
              aria-label="User login"
              bind:value={newMemberLogin}
              required
            />
            <select class="form-select form-select-sm w-auto" bind:value={newMemberRole} aria-label="Member role">
              <option value="viewer">viewer</option>
              <option value="maintainer">maintainer</option>
            </select>
            <button type="submit" class="btn btn-sm btn-primary">Grant access</button>
          </form>
        </div>
      </div>
    {/if}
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
