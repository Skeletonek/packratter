<script lang="ts">
  import { onMount } from 'svelte';
  import { api } from '$lib/api.js';
  import { showError } from '$lib/errorStore.js';
  import { formatBytes } from '$lib/format.js';
  import { usesTargets, type Env, type Package } from '$lib/types.js';

  export let repoName: string;
  export let repoType: string;
  export let sourceEnv: string;
  export let envs: Env[];

  interface Diff {
    onlyInFrom: Package[];
    onlyInTo: Package[];
    different: Package[];
  }

  let targetEnv = '';
  let toTarget = '';
  let onlyInFrom: Package[] = [];
  let onlyInTo: Package[] = [];
  let different: Package[] = [];
  let selected = new Set<string>();
  let promoting = false;
  let result = '';

  $: otherEnvs = envs.filter((e) => e.name !== sourceEnv);
  $: destTargets = usesTargets(repoType)
    ? (envs.find((e) => e.name === targetEnv)?.targets ?? [])
    : [];
  $: crossSuiteWarning =
    usesTargets(repoType) &&
    toTarget !== '' &&
    onlyInFrom.some(
      (p) => selected.has(p.filename) && p.targetSuite !== null && p.targetSuite !== toTarget,
    );

  async function loadDiff() {
    if (!targetEnv) return;
    const data = await api<Diff>(
      `/api/v1/repos/${repoName}/diff?from=${encodeURIComponent(sourceEnv)}&to=${encodeURIComponent(targetEnv)}`,
      undefined,
      'DIFF_FAILED',
    );
    if (!data) return;
    onlyInFrom = data.onlyInFrom;
    onlyInTo = data.onlyInTo;
    different = data.different;
    selected = new Set(onlyInFrom.map((p) => p.filename));
    if (usesTargets(repoType)) {
      // Prefer the suite the source packages already live in, else the first.
      const sourceSuites = new Set(onlyInFrom.map((p) => p.targetSuite ?? ''));
      toTarget =
        destTargets.find((t) => sourceSuites.has(t.suite))?.suite ?? destTargets[0]?.suite ?? '';
    }
  }

  function toggle(filename: string) {
    if (selected.has(filename)) selected.delete(filename);
    else selected.add(filename);
    selected = selected;
  }

  async function promote(useSelection: boolean) {
    promoting = true;
    result = '';
    try {
      const filenames = useSelection ? [...selected] : undefined;
      const data = await api<{ jobId: string | null; promoted: number; skipped: number }>(
        `/api/v1/repos/${repoName}/promote`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: sourceEnv,
            to: targetEnv,
            filenames,
            ...(usesTargets(repoType) && toTarget ? { toTarget } : {}),
          }),
        },
        'PROMOTE_FAILED',
      );
      if (!data) return;
      const { jobId, promoted, skipped } = data;
      result = `Promoted ${promoted}, skipped ${skipped}.`;
      if (jobId) {
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const data2 = await api<{ status: string; log: string }>(
            `/api/v1/jobs/${jobId}`,
            undefined,
            'PROMOTE_FAILED',
          );
          if (!data2) continue;
          if (data2.status === 'done') {
            result += ' Rebuild finished.';
            break;
          }
          if (data2.status === 'error') {
            showError('REBUILD_ERROR', data2.log || 'rebuild failed');
            break;
          }
        }
      }
      await loadDiff();
    } finally {
      promoting = false;
    }
  }

  onMount(() => {
    targetEnv = otherEnvs.some((e) => e.name === 'stable')
      ? 'stable'
      : (otherEnvs[0]?.name ?? '');
    void loadDiff();
  });
</script>

<div class="card shadow-sm">
  <div class="card-body">
    <h5 class="card-title">Promote</h5>
    {#if otherEnvs.length === 0}
      <p class="text-body-secondary mb-0">Create another env to promote packages into.</p>
    {:else}
      <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
        <span class="text-body-secondary">Promote from</span>
        <span class="badge text-bg-secondary">{sourceEnv}</span>
        <i class="bi bi-arrow-right"></i>
        <select class="form-select form-select-sm w-auto" bind:value={targetEnv} on:change={loadDiff}>
          {#each otherEnvs as env (env.id)}
            <option value={env.name}>{env.name}</option>
          {/each}
        </select>
        {#if usesTargets(repoType) && destTargets.length > 0}
          <span class="text-body-secondary ms-2">into target</span>
          <select class="form-select form-select-sm w-auto" bind:value={toTarget}>
            {#each destTargets as target (target.id)}
              <option value={target.suite}>
                {target.suite === '' ? '(repo root)' : target.suite}
              </option>
            {/each}
          </select>
        {/if}
      </div>

      {#if usesTargets(repoType) && destTargets.length === 0}
        <div class="alert alert-warning py-2 small">
          {targetEnv} has no distribution targets — add one there first.
        </div>
      {/if}

      {#if onlyInFrom.length > 0}
        <div class="table-responsive">
          <table class="table table-striped table-hover align-middle">
            <thead>
              <tr>
                <th></th>
                <th>Filename</th>
                <th>Version</th>
                <th>Arch</th>
                {#if usesTargets(repoType)}<th>Target</th>{/if}
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              {#each onlyInFrom as pkg (pkg.filename)}
                <tr>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Promote ${pkg.filename}`}
                      checked={selected.has(pkg.filename)}
                      on:change={() => toggle(pkg.filename)}
                    />
                  </td>
                  <td class="text-break">{pkg.filename}</td>
                  <td>{pkg.version ?? '—'}</td>
                  <td>{pkg.arch ?? '—'}</td>
                  {#if usesTargets(repoType)}<td>{pkg.targetSuite ?? '—'}</td>{/if}
                  <td>{formatBytes(pkg.size)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if crossSuiteWarning}
          <div class="alert alert-warning py-2 small">
            <i class="bi bi-exclamation-triangle me-1"></i>
            Some selected packages come from a different target than
            {#if toTarget}"{toTarget}"{:else}the destination{/if} — they will be served for that
            distribution after promoting.
          </div>
        {/if}
        <div class="d-flex flex-wrap gap-2">
          <button
            class="btn btn-primary"
            disabled={promoting || selected.size === 0 || (usesTargets(repoType) && !toTarget)}
            on:click={() => promote(true)}
          >
            Promote selected ({selected.size})
          </button>
          <button
            class="btn btn-outline-primary"
            disabled={promoting || (usesTargets(repoType) && !toTarget)}
            on:click={() => promote(false)}
          >
            Promote all
          </button>
        </div>
      {:else}
        <p class="text-body-secondary mb-0">
          Nothing to promote — {sourceEnv} has no packages missing from {targetEnv}.
        </p>
      {/if}

      {#if different.length > 0}
        <div class="alert alert-warning mt-3 mb-0">
          Same filename but different content in {targetEnv} (skipped by promote):
          {different.map((p) => p.filename).join(', ')}
        </div>
      {/if}
      {#if onlyInTo.length > 0}
        <p class="small text-body-secondary mt-2 mb-0">
          {onlyInTo.length} package(s) exist only in {targetEnv}.
        </p>
      {/if}
      {#if result}
        <div class="alert alert-success mt-3 mb-0">{result}</div>
      {/if}
    {/if}
  </div>
</div>
