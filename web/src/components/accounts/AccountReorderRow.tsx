import { GripVertical } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";

export interface AccountReorderState {
  draggingId: string | null;
  draggingFromIndex: number | null;
  dropSlot: number | null;
  dropTargetIndex: number | null;
  handleStartDrag: (e: ReactPointerEvent<Element>, id: string, fromIndex: number) => void;
  handleKeyDown: (e: ReactKeyboardEvent<Element>, index: number) => void;
}

export interface AccountReorderRowProps {
  rowAttr: "data-acct-row-id" | "data-key-row-id";
  id: string;
  label: string;
  index: number;
  totalCount: number;
  locked: boolean;
  canSort: boolean;
  busyReorder: boolean;
  gripTip: string;
  drag: AccountReorderState;
  children: (reorderGrip: ReactNode) => ReactNode;
}

export function AccountReorderRow({
  rowAttr,
  id,
  label,
  index,
  totalCount,
  locked,
  canSort,
  busyReorder,
  gripTip,
  drag,
  children,
}: AccountReorderRowProps) {
  const isDragging = drag.draggingId === id;
  const showBefore =
    drag.draggingId !== null &&
    drag.dropSlot === index &&
    drag.dropTargetIndex !== drag.draggingFromIndex;
  const showAfter =
    drag.draggingId !== null &&
    index === totalCount - 1 &&
    drag.dropSlot === totalCount &&
    drag.dropTargetIndex !== drag.draggingFromIndex;

  const grip: ReactNode = canSort ? (
    locked ? (
      <span className="acct-drag-spacer" aria-hidden="true" />
    ) : (
      <button
        type="button"
        className="icon-btn acct-card-icon-btn acct-drag-grip"
        aria-label={`${label} ${gripTip}`}
        title={gripTip}
        disabled={busyReorder}
        onPointerDown={(e) => drag.handleStartDrag(e, id, index)}
        onKeyDown={(e) => drag.handleKeyDown(e, index)}
      >
        <GripVertical size={13} />
      </button>
    )
  ) : undefined;

  const attrProps =
    rowAttr === "data-acct-row-id" ? { "data-acct-row-id": id } : { "data-key-row-id": id };

  return (
    <div
      {...attrProps}
      className={`acct-reorder-row${isDragging ? " is-dragging" : ""}${showBefore ? " is-drop-before" : ""}${showAfter ? " is-drop-after" : ""}`}
    >
      {children(grip)}
    </div>
  );
}
