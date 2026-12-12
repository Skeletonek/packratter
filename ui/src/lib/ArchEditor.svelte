<script lang="ts">
  /**
   * Toggles through known architectures and allows adding custom ones —
   * the same preset-plus-custom pattern the distribution targets use.
   */
  export let known: string[] = [];
  /** Bound list of selected architectures; empty = no restriction. */
  export let value: string[] = [];

  let customInput = '';

  $: selected = new Set(value);
  $: custom = value.filter((arch) => !known.includes(arch));

  function toggle(arch: string) {
    selected = new Set(value);
    if (selected.has(arch)) selected.delete(arch);
    else selected.add(arch);
    value = [...selected];
  }

  function addCustom() {
    const arch = customInput.trim().toLowerCase();
    customInput = '';
    if (!arch || !/^[a-z0-9_]+$/.test(arch) || value.includes(arch)) return;
    value = [...value, arch];
  }
</script>

<div class="d-flex flex-wrap gap-1 align-items-center arch-editor">
  {#each known as arch (arch)}
    <button
      type="button"
      class="btn btn-sm arch-toggle"
      class:arch-on={selected.has(arch)}
      aria-pressed={selected.has(arch)}
      title={selected.has(arch) ? `Allow ${arch}` : `${arch} not allowed`}
      on:click={() => toggle(arch)}
    >
      {arch}
    </button>
  {/each}
  {#each custom as arch (arch)}
    <span class="badge text-bg-dark arch-custom">
      {arch}
      <button
        type="button"
        class="btn-close btn-close-white ms-1"
        style="font-size: 0.6rem;"
        aria-label={`Remove ${arch}`}
        on:click={() => toggle(arch)}
      ></button>
    </span>
  {/each}
  <span class="d-inline-flex gap-1 ms-1">
    <input
      class="form-control form-control-sm arch-custom-input"
      placeholder="custom arch…"
      aria-label="Add a custom architecture"
      bind:value={customInput}
      on:keydown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addCustom();
        }
      }}
    />
    <button
      class="btn btn-sm btn-outline-secondary arch-add"
      type="button"
      disabled={!customInput.trim()}
      aria-label="Add custom architecture"
      on:click={addCustom}
    >
      <i class="bi bi-plus-lg"></i>
    </button>
  </span>
</div>

<style>
  .arch-toggle {
    border: 1px solid var(--bs-border-color);
    --bs-btn-padding-y: 0.05rem;
    --bs-btn-padding-x: 0.45rem;
    --bs-btn-font-size: 0.75rem;
    color: var(--bs-body-color);
  }
  .arch-toggle.arch-on {
    background-color: var(--bs-primary);
    border-color: var(--bs-primary);
    color: #fff;
  }
  .arch-custom-input {
    width: 7rem;
    padding: 0.1rem 0.4rem;
    font-size: 0.75rem;
  }
  .arch-add {
    --bs-btn-padding-y: 0.05rem;
    --bs-btn-padding-x: 0.4rem;
  }
</style>
