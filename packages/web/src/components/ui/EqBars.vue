<script setup lang="ts">
/** Animated equalizer bars; freezes (low bars) when not playing. */
defineProps<{ playing: boolean; bars?: number }>();
</script>

<template>
  <span class="inline-flex h-3.5 items-end gap-[2px]" aria-hidden="true">
    <span
      v-for="i in bars ?? 4"
      :key="i"
      class="w-[3px] origin-bottom rounded-full bg-linear-to-t from-brand-400 to-accent-400"
      :class="playing ? 'animate-eq h-full' : 'h-1 opacity-60'"
      :style="playing ? { animationDelay: `${(i * 137) % 600}ms`, animationDuration: `${800 + ((i * 211) % 500)}ms` } : {}"
    />
  </span>
</template>
