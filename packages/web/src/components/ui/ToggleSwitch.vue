<script setup lang="ts">
defineProps<{
  modelValue: boolean;
  disabled?: boolean;
  size?: 'sm' | 'md';
  label?: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="modelValue"
    :aria-label="label"
    :disabled="disabled"
    class="relative inline-flex shrink-0 items-center rounded-full border transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40"
    :class="[
      size === 'sm' ? 'h-5 w-9' : 'h-6 w-11',
      modelValue
        ? 'border-transparent bg-linear-to-r from-brand-500 to-accent-500 shadow-[0_0_12px] shadow-brand-500/40'
        : 'border-white/10 bg-slate-700/70 hover:bg-slate-600/70',
    ]"
    @click="emit('update:modelValue', !modelValue)"
  >
    <span
      class="inline-block rounded-full bg-white shadow-md transition-transform duration-200"
      :class="[
        size === 'sm' ? 'size-3.5' : 'size-4.5',
        modelValue
          ? size === 'sm'
            ? 'translate-x-[1.1rem]'
            : 'translate-x-[1.3rem]'
          : 'translate-x-[0.2rem]',
      ]"
    />
  </button>
</template>
