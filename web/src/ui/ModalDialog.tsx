import { useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from "react";

export interface ModalDialogProps {
  active?: boolean;
  className?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocus?: boolean;
  backdropCloseEvent?: "click" | "mousedown";
  onRequestClose?: () => void;
  onBackdropClose?: () => void;
  children: ReactNode;
}

// During a React commit, native blur may not have run yet on a newly disabled control.
export function recoverFocusAfterDisable(container: HTMLElement): void {
  const { activeElement: active, body } = container.ownerDocument;
  const disabledHere = active && container.contains(active) && active.matches(":disabled");
  if (active !== body && !disabledHere) return;
  const focusable = container.querySelector<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])',
  );
  if (focusable) focusable.focus({ preventScroll: true });
}

export function ModalDialog({
  active = true,
  className,
  ariaLabel,
  ariaLabelledBy,
  initialFocusRef,
  restoreFocus = true,
  backdropCloseEvent = "click",
  onRequestClose,
  onBackdropClose,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  useEffect(() => {
    const el = dialogRef.current;
    if (!el || !active) return;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!el.open) el.showModal();
    initialFocusRefRef.current?.current?.focus({ preventScroll: true });
    return () => {
      if (el.open) el.close();
      if (restoreFocusRef.current && prev?.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [active]);

  if (!active) return null;

  const handleBackdrop = (e: MouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget) (onBackdropClose ?? onRequestClose)?.();
  };

  return (
    <dialog
      ref={dialogRef}
      className={className ? `modal-dialog ${className}` : "modal-dialog"}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onRequestClose?.();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.stopPropagation();
      }}
      onClick={backdropCloseEvent === "click" ? handleBackdrop : undefined}
      onMouseDown={backdropCloseEvent === "mousedown" ? handleBackdrop : undefined}
    >
      {children}
    </dialog>
  );
}
