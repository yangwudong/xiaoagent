<script setup lang="ts">
import { ref, watch } from 'vue';
import { Disc3 } from '@lucide/vue';

const props = defineProps<{
  src?: string;
  size?: string;
  spinning?: boolean;
  rounded?: string;
}>();

const failed = ref(false);
watch(
  () => props.src,
  () => {
    failed.value = false;
  }
);
</script>

<template>
  <div
    class="relative shrink-0 overflow-hidden border border-white/[0.06] bg-linear-to-br from-slate-800 to-slate-900"
    :class="[size ?? 'size-10', rounded ?? 'rounded-lg']"
  >
    <img
      v-if="src && !failed"
      :src="src"
      loading="lazy"
      referrerpolicy="no-referrer"
      alt=""
      class="size-full object-cover"
      @error="failed = true"
    />
    <div v-else class="flex size-full items-center justify-center text-slate-500">
      <Disc3 class="size-1/2" :class="spinning ? 'animate-[spin_4s_linear_infinite] text-brand-300' : ''" />
    </div>
    <slot />
  </div>
</template>
