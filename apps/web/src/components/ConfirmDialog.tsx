import { useEffect, useId, useRef, type ReactNode } from 'react';

interface Props {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  /** Working: nothing can be pressed and the dialog stays open until the work ends. */
  busy?: boolean;
  /** Only the confirm button is unavailable (nothing to confirm yet); Cancel and Escape still close. */
  confirmDisabled?: boolean;
  error?: string | null;
  tone?: 'danger' | 'primary';
  /** The ID of a form in the body: the confirm button submits it, so Enter in a field confirms too. */
  formId?: string;
  /** A wider dialog for lists and tables (reviews, pickers). */
  wide?: boolean;
  /** The closing button's words when 'Cancel' would mislead (for example after something already happened). */
  cancelLabel?: string;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * A modal confirmation on the native <dialog> element: focus moves into it,
 * stays there, Escape closes it and focus returns to the opening control.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busy = false,
  confirmDisabled = false,
  error = null,
  tone = 'danger',
  formId,
  wide = false,
  cancelLabel = 'Cancel',
  onConfirm,
  onClose,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      cancelRef.current?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog dialog--wide' : 'dialog'}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <h2 id={titleId} className="dialog__title">
        {title}
      </h2>
      <div className="dialog__body">{children}</div>
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="dialog__actions">
        <button ref={cancelRef} type="button" className="btn btn--secondary" onClick={onClose} disabled={busy}>
          {cancelLabel}
        </button>
        <button
          type={formId ? 'submit' : 'button'}
          form={formId}
          className={tone === 'danger' ? 'btn btn--danger' : 'btn btn--primary'}
          onClick={formId ? undefined : onConfirm}
          disabled={busy || confirmDisabled}
        >
          {busy ? 'Working…' : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
