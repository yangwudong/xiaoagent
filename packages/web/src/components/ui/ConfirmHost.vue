<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { TriangleExclamationPoint, CircleQuestionMark } from '@lucide/vue';
import { confirmState, settleConfirm } from '../../confirm';

const confirmBtn = ref<HTMLButtonElement | null>(null);

watch(
  () => confirmState.open,
  async (open) => {
    if (open) {
      await nextTick();
      confirmBtn.value?.focus();
    }
  }
);
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition duration-150 ease-out"
      enter-from-class="opacity-0"
      leave-active-class="transition duration-100 ease-in"
      leave-to-class="opacity-0"
    >
      <div
        v-if="confirmState.open"
        class="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm"
        role="dialog"
        aria-modal="true"
        @click.self="settleConfirm(false)"
        @keydown.esc="settleConfirm(false)"
      >
        <div class="card w-full max-w-sm animate-fade-in border-white/10 bg-slate-900/95 p-5">
          <div class="flex gap-3.5">
            <div
              class="flex size-10 shrink-0 items-center justify-center rounded-xl"
              :class="confirmState.danger ? 'bg-rose-500/15 text-rose-400' : 'bg-brand-500/15 text-brand-300'"
            >
              <TriangleExclamationPoint v-if="confirmState.danger" class="size-5" />
              <CircleQuestionMark v-else class="size-5" />
            </div>
            <div class="min-w-0 pt-0.5">
              <h3 class="text-base font-semibold text-white">{{ confirmState.title }}</h3>
              <p v-if="confirmState.message" class="mt-1.5 text-sm leading-relaxed text-slate-400">
                {{ confirmState.message }}
              </p>
            </div>
          </div>
          <div class="mt-5 flex justify-end gap-2">
            <button class="btn btn-secondary" @click="settleConfirm(false)">
              {{ confirmState.cancelText || '取消' }}
            </button>
            <button
              ref="confirmBtn"
              class="btn"
              :class="confirmState.danger ? 'btn-danger-solid' : 'btn-primary'"
              @click="settleConfirm(true)"
            >
              {{ confirmState.confirmText || '确定' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
