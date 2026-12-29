import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

/**
 * A disclosure popover: a button that opens a panel beside it. Escape, a click
 * outside or choosing a link closes it and focus returns to the button. Arrow
 * keys move between the panel's controls. The panel stays mounted after the
 * first open so closing can animate; it is hidden from assistive technology
 * and the tab order while closed.
 */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useCallback(() => {
    setMounted(true);
    setOpen((v) => !v);
  }, []);
  const close = useCallback((restore = true) => {
    setOpen(false);
    if (restore) trigger.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const t = event.target as Node;
      if (panel.current?.contains(t) || trigger.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    };
    // Tabbing out of the panel and its button closes it.
    const onFocusIn = (event: FocusEvent) => {
      const t = event.target as Node;
      if (panel.current?.contains(t) || trigger.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [open, close]);

  return [{ open, mounted, toggle, close }, trigger, panel] as const;
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]';

export interface PopoverState {
  open: boolean;
  mounted: boolean;
  toggle: () => void;
  close: (restore?: boolean) => void;
}

export function PopoverPanel({
  state,
  panel,
  label,
  children,
  className = '',
  align = 'end',
  id,
}: {
  state: PopoverState;
  panel: RefObject<HTMLDivElement | null>;
  label: string;
  children: ReactNode;
  className?: string;
  align?: 'start' | 'end';
  id: string;
}) {
  const { open, mounted, close } = state;
  useEffect(() => {
    if (!open) return;
    // Move focus into the panel so keyboard users land on its first control.
    const first = panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? null;
    first?.focus();
  }, [open, panel]);
  if (!mounted) return null;
  return (
    <div
      ref={panel}
      id={id}
      role="region"
      aria-label={label}
      className={`popover popover--${align} ${className}`.trim()}
      data-state={open ? 'open' : 'closed'}
      inert={!open}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        const items = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
        if (items.length === 0) return;
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
        items[(next + items.length) % items.length]?.focus();
        event.preventDefault();
      }}
      onClick={(event) => {
        // Following a link inside closes the panel; the new page takes focus.
        if ((event.target as Element).closest('a[href]')) close(false);
      }}
    >
      {children}
    </div>
  );
}

export function useIds(prefix: string) {
  const id = useId();
  return `${prefix}-${id.replace(/[^a-zA-Z0-9-]/g, '')}`;
}
