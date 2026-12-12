<script lang="ts">
  /**
   * The package-manager "face" of a repository: a 3D cardboard package box
   * with the distribution logos printed on its side faces. One generated box
   * asset, deterministically tinted and composited per type; flatpak is
   * already a box, so it is just its logo.
   */
  import boxDeb from '$lib/assets/box-deb.png';
  import boxRpm from '$lib/assets/box-rpm.png';
  import boxPacman from '$lib/assets/box-pacman.png';
  import flatpakLogo from '$lib/assets/flatpak.png';

  export let type: string;
  export let size: 'sm' | 'lg' = 'lg';

  const BOXES: Record<string, { src: string; title: string }> = {
    deb: { src: boxDeb, title: 'APT (deb)' },
    rpm: { src: boxRpm, title: 'DNF (rpm)' },
    pacman: { src: boxPacman, title: 'Pacman (pkg.tar.zst)' },
    flatpak: { src: flatpakLogo, title: 'Flatpak' },
  };

  $: box = BOXES[type] ?? null;
</script>

{#if box}
  <img
    class="distro-box"
    class:distro-box-sm={size === 'sm'}
    src={box.src}
    alt={box.title}
    title={box.title}
    loading="lazy"
  />
{/if}

<style>
  .distro-box {
    width: 3.4rem;
    height: auto;
    flex-shrink: 0;
    display: block;
  }
  .distro-box-sm {
    width: 1.9rem;
  }
</style>
