<script setup lang="ts">
import { ref, watch } from 'vue';
import { Disc3 } from '@lucide/vue';
import { lookupCover } from '../../ui';

const props = defineProps<{
  src?: string;
  size?: string;
  spinning?: boolean;
  rounded?: string;
  /** When set and `src` is missing/broken, ask the server for a cross-platform cover. */
  lookup?: { title: string; artist: string; album?: string; platform?: string };
}>();

const currentSrc = ref<string | undefined>(props.src);
const failed = ref(false);
let triedLookup = false;

async function tryLookup() {
  if (triedLookup || !props.lookup?.title || !props.lookup.artist) return;
  // 有声 episodes / podcasts have their own art (or none); online song covers would be wrong
  if (props.lookup.platform === 'audio' || props.lookup.platform === 'podcast') return;
  triedLookup = true;
  const pic = await lookupCover(props.lookup);
  if (pic && pic !== currentSrc.value) {
    currentSrc.value = pic;
    failed.value = false;
  }
}

watch(
  () => [props.src, props.lookup?.title, props.lookup?.artist] as const,
  () => {
    currentSrc.value = props.src;
    failed.value = false;
    triedLookup = false;
    if (!props.src) void tryLookup();
  },
  { immediate: true }
);

function onError() {
  failed.value = true;
  void tryLookup();
}
</script>

<template>
  <div
    class="relative shrink-0 overflow-hidden border border-white/[0.06] bg-linear-to-br from-slate-800 to-slate-900"
    :class="[size ?? 'size-10', rounded ?? 'rounded-lg']"
  >
    <img
      v-if="currentSrc && !failed"
      :src="currentSrc"
      loading="lazy"
      referrerpolicy="no-referrer"
      alt=""
      class="size-full object-cover"
      @error="onError"
    />
    <div v-else class="flex size-full items-center justify-center text-slate-500">
      <Disc3 class="size-1/2" :class="spinning ? 'animate-[spin_4s_linear_infinite] text-brand-300' : ''" />
    </div>
    <slot />
  </div>
</template>
