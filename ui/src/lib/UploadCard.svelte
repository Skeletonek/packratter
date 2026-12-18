<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import { apiUpload } from '$lib/api.js';
  import { usesTargets, type Target } from '$lib/types.js';

  export let repoName: string;
  export let repoType: string;
  export let env: string;
  /** The active env's distribution targets; empty for pacman/flatpak. */
  export let targets: Target[] = [];

  const dispatch = createEventDispatcher<{ uploaded: { filename: string; jobId: string } }>();

  const ACCEPT: Record<string, string> = {
    pacman: '.pkg.tar.zst,.pkg.tar.xz',
    deb: '.deb',
    rpm: '.rpm',
    flatpak: '.flatpak',
  };
  const HINT: Record<string, string> = {
    pacman: 'Select a .pkg.tar.zst or .pkg.tar.xz file.',
    deb: 'Select a .deb package.',
    rpm: 'Select an .rpm package.',
    flatpak: 'Select a .flatpak bundle.',
  };

  let file: FileList | null = null;
  let uploading = false;
  let uploadMessage = '';
  let uploadTarget = '';
  let progress = 0;

  // Follow the env's first target until the user picks one; reset per env.
  $: if (!targets.some((t) => t.suite === uploadTarget)) {
    uploadTarget = targets[0]?.suite ?? '';
  }

  async function upload() {
    if (!file || file.length === 0) return;
    uploading = true;
    uploadMessage = '';
    progress = 0;
    try {
      const targetParam =
        usesTargets(repoType) && uploadTarget ? `?target=${encodeURIComponent(uploadTarget)}` : '';
      const data = await apiUpload<{ filename: string; jobId: string }>(
        `/api/v1/repos/${repoName}/${env}/packages${targetParam}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file[0],
        },
        'UPLOAD_FAILED',
        (percent) => (progress = percent),
      );
      if (!data) return;
      uploadMessage = `Uploaded ${data.filename}; job ${data.jobId}`;
      dispatch('uploaded', data);
    } finally {
      uploading = false;
      file = null;
    }
  }
</script>

<div class="card shadow-sm mb-4">
  <div class="card-body">
    <h5 class="card-title">Upload package</h5>
    <p class="text-body-secondary">{HINT[repoType] ?? HINT.pacman}</p>
    <div class="mb-3">
      <input class="form-control" type="file" accept={ACCEPT[repoType] ?? ACCEPT.pacman} bind:files={file} />
    </div>
    {#if usesTargets(repoType)}
      {#if targets.length === 0}
        <div class="alert alert-warning py-2 small">
          This environment has no distribution targets — add one in Settings before uploading.
        </div>
      {:else}
        <div class="mb-3">
          <label for="upload-target" class="form-label small">Distribution target</label>
          <select id="upload-target" class="form-select form-select-sm w-auto" bind:value={uploadTarget}>
            {#each targets as target (target.id)}
              <option value={target.suite}>
                {target.suite === '' ? `${env} (repo root)` : target.suite}
                {target.label && target.label !== target.suite ? `— ${target.label}` : ''}
              </option>
            {/each}
          </select>
        </div>
      {/if}
    {/if}
    {#if uploading}
      <div class="progress mb-2" style="height: 0.75rem">
        <div
          class="progress-bar progress-bar-striped progress-bar-animated"
          style="width: {progress}%"
        ></div>
      </div>
    {/if}
    <button
      class="btn btn-primary"
      on:click={upload}
      disabled={uploading || !file || (usesTargets(repoType) && targets.length === 0)}
    >
      {#if uploading}
        <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
        Uploading… {progress}%
      {:else}
        Upload
      {/if}
    </button>
    {#if uploadMessage}
      <div class="alert alert-success mt-3 mb-0">{uploadMessage}</div>
    {/if}
  </div>
</div>
