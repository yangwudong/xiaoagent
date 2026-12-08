<script setup lang="ts">
import { computed } from 'vue';
import { platformStyle } from '../../api';

const props = defineProps<{
  platform: string;
  size?: 'xs' | 'sm';
}>();

const meta = computed(() => platformStyle(props.platform));
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full font-medium"
    :class="[meta.badgeClass, size === 'xs' ? 'px-1.5 py-px text-[10px]' : 'px-2 py-0.5 text-[11px]']"
  >
    <span class="size-1.5 rounded-full" :style="{ backgroundColor: meta.dot }" />
    {{ meta.name }}<slot />
  </span>
</template>
