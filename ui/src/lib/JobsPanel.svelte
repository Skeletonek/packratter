<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { api } from '$lib/api.js';
  import { formatDate } from '$lib/format.js';
  import type { JobInfo } from '$lib/types.js';

  export let repoName: string;
  /** The env the Refresh indexes action targets. */
  export let env: string;
  export let canRebuild = false;

  let jobs: JobInfo[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;

  async function load() {
    const data = await api<JobInfo[]>(
      `/api/v1/jobs?repo=${encodeURIComponent(repoName)}`,
      undefined,
      'JOBS_FAILED',
    );
    if (!data) return;
    jobs = data;
    const active = jobs.some((j) => j.status === 'pending' || j.status === 'running');
    if (active && !timer) {
      timer = setInterval(() => void load(), 1500);
    } else if (!active && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  async function retry(jobId: string) {
    const data = await api(
      `/api/v1/jobs/${jobId}/retry`,
      { method: 'POST' },
      'RETRY_FAILED',
    );
    if (data === null) return;
    await load();
  }

  async function refreshIndexes() {
    const data = await api<{ jobId: string }>(
      `/api/v1/repos/${repoName}/envs/${env}/rebuild`,
      { method: 'POST' },
      'REBUILD_FAILED',
    );
    if (data === null) return;
    await load();
  }

  onMount(() => {
    void load();
  });

  onDestroy(() => {
    if (timer) clearInterval(timer);
  });
</script>

{#if canRebuild}
  <div class="card shadow-sm mb-3">
    <div class="card-body d-flex flex-wrap align-items-center gap-2 py-2">
      <button type="button" class="btn btn-sm btn-outline-primary" on:click={() => void refreshIndexes()}>
        <i class="bi bi-arrow-clockwise"></i> Refresh indexes
      </button>
      <span class="small text-body-secondary">
        Regenerates the {env} environment's metadata and re-signs it.
      </span>
    </div>
  </div>
{/if}

<div class="card shadow-sm">
  <div class="card-body">
    <h5 class="card-title">Jobs</h5>
    {#if jobs.length > 0}
      <div class="list-group">
        {#each jobs as job}
          <div class="list-group-item">
            <div class="d-flex flex-wrap align-items-center justify-content-between gap-2">
              <div class="d-flex flex-wrap align-items-center gap-2">
                <code class="small text-truncate" style="max-width: 16rem;">{job.id}</code>
                <span class="small text-body-secondary text-nowrap">{formatDate(job.createdAt)}</span>
              </div>
              <div class="d-flex align-items-center gap-2">
                <span
                  class="badge"
                  class:text-bg-success={job.status === 'done'}
                  class:text-bg-danger={job.status === 'error'}
                  class:text-bg-warning={job.status !== 'done' && job.status !== 'error'}
                >
                  {job.status}
                </span>
                {#if job.status === 'done' || job.status === 'error'}
                  <button class="btn btn-sm btn-outline-secondary" on:click={() => retry(job.id)}>
                    <i class="bi bi-arrow-clockwise"></i> Retry
                  </button>
                {/if}
              </div>
            </div>
            {#if job.errorMessage}
              <div class="alert alert-danger py-1 px-2 mt-2 mb-0 small">
                <code>{job.errorCode ?? 'ERROR'}</code> {job.errorMessage}
              </div>
            {/if}
            {#if job.log}
              <details class="mt-2">
                <summary class="small user-select-none">Show log</summary>
                <pre class="mt-2 p-2 rounded bg-body-tertiary border small mb-0"><code>{job.log}</code></pre>
              </details>
            {/if}
          </div>
        {/each}
      </div>
    {:else}
      <p class="text-body-secondary mb-0">No jobs yet.</p>
    {/if}
  </div>
</div>
