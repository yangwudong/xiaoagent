import { reactive } from 'vue';

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface ConfirmState extends ConfirmOptions {
  open: boolean;
  resolve: ((ok: boolean) => void) | null;
}

export const confirmState = reactive<ConfirmState>({
  open: false,
  title: '',
  resolve: null,
});

/** Promise-based replacement for window.confirm(), rendered by <ConfirmHost>. */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  confirmState.resolve?.(false);
  Object.assign(confirmState, {
    message: undefined,
    confirmText: undefined,
    cancelText: undefined,
    danger: false,
    ...opts,
    open: true,
  });
  return new Promise((resolve) => {
    confirmState.resolve = resolve;
  });
}

export function settleConfirm(ok: boolean): void {
  const r = confirmState.resolve;
  confirmState.open = false;
  confirmState.resolve = null;
  r?.(ok);
}
