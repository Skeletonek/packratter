<script lang="ts">
  import { createEventDispatcher, onMount } from 'svelte';
  import { api } from '$lib/api.js';
  import { showNotice } from '$lib/noticeStore.js';
  import { distros, loadDistros, type DistroPreset } from '$lib/distroStore.js';
  import ArchEditor from '$lib/ArchEditor.svelte';
  import { usesTargets, type Env, type Member, type Target } from '$lib/types.js';

  export let repoName: string;
  export let repoType: string;
  export let envs: Env[];
  export let activeEnv: string;
  export let yourRole: string;
  /** flatpak only: owned by the page, saved here. */
  export let branchMode: string;
  export let savedBranchMode: string;

  const dispatch = createEventDispatcher<{ changed: void }>();

  let savingBranchMode = false;
  /** Bound so the page keeps ownership; the save PATCHes and re-signs. */
  export let allUsers: boolean;
  let members: Member[] = [];
  let newMemberLogin = '';
  let newMemberRole = 'viewer';

  let archDrafts: Record<string, string[]> = {};
  let envArchsDraft: string[] = [];
  let newTargetPreset = '';
  let newTargetSuite = '';
  let newTargetLabel = '';
  let newTargetArches: string[] = [];

  $: envTargets = envs.find((e) => e.name === activeEnv)?.targets ?? [];
  $: presets = $distros ? (repoType === 'rpm' ? $distros.rpm : $distros.deb) : [];
  $: knownArches = $distros?.arches[repoType] ?? [];
  // Fresh drafts on every load of the parent; user edits live in between.
  $: archDrafts = Object.fromEntries(envTargets.map((t) => [t.id, [...t.arches]]));
  $: envArchsDraft = envs.find((e) => e.name === activeEnv)?.archs?.split(',').filter(Boolean) ?? [];

  onMount(() => {
    loadDistros();
    void loadMembers();
  });

  // Silently empty for non-admins: the members API is admin-only and the
  // card that shows the list is too.
  async function loadMembers(): Promise<void> {
    const res = await fetch(`/api/v1/repos/${repoName}/members`);
    const json = await res.json();
    members = json.success ? (json.data as Member[]) : [];
  }

  async function addMember() {
    const data = await api<{ login: string }>(
      `/api/v1/repos/${repoName}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: newMemberLogin.trim(), role: newMemberRole }),
      },
      'MEMBER_REJECTED',
    );
    if (!data) return;
    newMemberLogin = '';
    showNotice('Access granted.');
    await loadMembers();
  }

  async function setMemberRole(member: Member, role: string) {
    const data = await api(
      `/api/v1/repos/${repoName}/members/${member.login}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      },
      'MEMBER_REJECTED',
    );
    if (data === null) await loadMembers();
  }

  async function removeMember(member: Member) {
    if (!confirm(`Remove access of "${member.login}" from ${repoName}?`)) return;
    const data = await api(
      `/api/v1/repos/${repoName}/members/${member.login}`,
      { method: 'DELETE' },
      'MEMBER_REJECTED',
    );
    if (data === null) return;
    await loadMembers();
  }

  async function saveAllUsers(checked: boolean) {
    const data = await api(
      `/api/v1/repos/${repoName}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allUsers: checked }),
      },
      'PATCH_REPO_FAILED',
    );
    if (data === null) allUsers = !checked;
  }

  async function saveBranchMode() {
    savingBranchMode = true;
    try {
      const data = await api(
        `/api/v1/repos/${repoName}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branchMode }),
        },
        'PATCH_REPO_FAILED',
      );
      if (data === null) return;
      showNotice('Flatpak branch naming updated; new uploads use the selected setting.');
      dispatch('changed');
    } finally {
      savingBranchMode = false;
    }
  }

  function newTargetPayload(): Record<string, unknown> | null {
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
    return null;
  }

  function resetNewTargetForm() {
    newTargetPreset = '';
    newTargetSuite = '';
    newTargetLabel = '';
    newTargetArches = [];
  }

  async function addTarget() {
    const payload = newTargetPayload();
    if (!payload) return;
    const data = await api<Target>(
      `/api/v1/repos/${repoName}/envs/${activeEnv}/targets`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'CREATE_TARGET_FAILED',
    );
    if (!data) return;
    resetNewTargetForm();
    showNotice(`Target "${data.suite}" added to ${activeEnv}.`);
    dispatch('changed');
  }

  async function addTargetToAllEnvs() {
    const payload = newTargetPayload();
    if (!payload) return;
    const data = await api<{ created: number }>(
      `/api/v1/repos/${repoName}/targets`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'CREATE_TARGET_FAILED',
    );
    if (!data) return;
    resetNewTargetForm();
    showNotice(`Target added to ${data.created} environment(s).`);
    dispatch('changed');
  }

  async function saveTargetArches(target: Target) {
    const data = await api(
      `/api/v1/repos/${repoName}/envs/${activeEnv}/targets/${target.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ arches: archDrafts[target.id] ?? [] }),
      },
      'PATCH_TARGET_FAILED',
    );
    if (data === null) return;
    showNotice(`Architectures for "${target.suite}" updated.`);
  }

  async function deleteTarget(target: Target) {
    if (
      !confirm(
        `Delete target "${target.suite}" from ${activeEnv}? Its metadata is removed on the next rebuild.`,
      )
    )
      return;
    const data = await api<{ jobId: string }>(
      `/api/v1/repos/${repoName}/envs/${activeEnv}/targets/${target.id}`,
      { method: 'DELETE' },
      'DELETE_TARGET_FAILED',
    );
    if (!data) return;
    showNotice(`Target "${target.suite}" deleted; rebuild job ${data.jobId}.`);
    dispatch('changed');
  }

  async function saveEnvArchs() {
    const data = await api(
      `/api/v1/repos/${repoName}/envs/${activeEnv}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archs: envArchsDraft.length ? envArchsDraft : null }),
      },
      'PATCH_ENV_FAILED',
    );
    if (data === null) return;
    showNotice('Architecture allowlist updated.');
  }
</script>

{#if usesTargets(repoType)}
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
            <input class="form-control form-control-sm w-auto" style="width: 9rem;" placeholder="suite" bind:value={newTargetSuite} />
            <input class="form-control form-control-sm w-auto" style="width: 10rem;" placeholder="label (optional)" bind:value={newTargetLabel} />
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
