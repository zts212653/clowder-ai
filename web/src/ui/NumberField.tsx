import { ChevronDown } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import {
  clampNumber,
  computePopoverPosition,
  formatNumberTrigger,
  parseIntegerDraft,
  sanitizeDecimalInput,
  stepDecimalDraft,
  stepIntegerValue,
  type NumberFieldPreset,
  type NumberFieldSentinel,
  type NumberFieldSlider,
} from "../lib/numberField";
import "./NumberField.css";

const POPOVER_WIDTH = 224;
const POPOVER_EST_HEIGHT = 176;

export interface PresetNumberFieldProps {
  value: number;
  onChange: (next: number) => void;
  /** Fired when user finishes choosing (preset click, slider release, custom Enter/blur). */
  onCommit?: (next: number) => void;
  presets: NumberFieldPreset[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  sentinel?: NumberFieldSentinel;
  slider?: NumberFieldSlider;
  popTitle?: string;
  rangeHint?: string;
  customPlaceholder?: string;
  variant?: "card" | "recessed" | "inset";
  size?: "md" | "sm";
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
}

export interface PlainNumberFieldProps {
  presets?: undefined;
  id?: string;
  value: string;
  onChange: (next: string) => void;
  onCommit?: (next: string) => void;
  min?: number;
  max?: number;
  step?: number;
  decimals?: number;
  prefix?: string;
  unit?: string;
  placeholder?: string;
  fullWidth?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
}

export type NumberFieldProps = PresetNumberFieldProps | PlainNumberFieldProps;

function usePresetPopoverDismiss({
  open,
  triggerRef,
  popRef,
  customDirtyRef,
  customDraftRef,
  escCancelRef,
  syncPosition,
  commitDraftValue,
  setOpen,
}: {
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  popRef: RefObject<HTMLDivElement | null>;
  customDirtyRef: RefObject<boolean>;
  customDraftRef: RefObject<string>;
  escCancelRef: RefObject<boolean>;
  syncPosition: () => void;
  commitDraftValue: (raw: string) => void;
  setOpen: Dispatch<SetStateAction<boolean>>;
}) {
  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
  }, [open, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) return;
      if (customDirtyRef.current) {
        customDirtyRef.current = false;
        commitDraftValue(customDraftRef.current);
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        escCancelRef.current = true;
        customDirtyRef.current = false;
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onReposition = () => syncPosition();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, syncPosition, commitDraftValue, triggerRef, popRef, customDirtyRef, customDraftRef, escCancelRef, setOpen]);
}

interface PresetNumberPopoverProps {
  popRef: RefObject<HTMLDivElement | null>;
  anchorEl: HTMLElement | null;
  pos: { top: number; left: number };
  popTitle?: string;
  rangeHint?: string;
  ariaLabel?: string;
  presets: NumberFieldPreset[];
  value: number;
  slider?: NumberFieldSlider;
  sliderVal: number;
  step: number;
  min?: number;
  max?: number;
  sentinel?: NumberFieldSentinel;
  unit?: string;
  isSentinel: boolean;
  customDraft: string;
  customPlaceholder?: string;
  onSelectPreset: (next: number) => void;
  onSliderChange: (next: number) => void;
  onFlushSliderCommit: () => void;
  onCustomChange: (next: string) => void;
  onCustomBlur: () => void;
  onCustomCommitClose: () => void;
  onCustomStep: (delta: number) => void;
}

function PresetNumberCustomRow(p: Pick<
  PresetNumberPopoverProps,
  | "customDraft"
  | "customPlaceholder"
  | "isSentinel"
  | "value"
  | "ariaLabel"
  | "min"
  | "max"
  | "step"
  | "sentinel"
  | "unit"
  | "onCustomChange"
  | "onCustomBlur"
  | "onCustomCommitClose"
  | "onCustomStep"
>) {
  const { L } = useI18n();
  return (
    <div className="nf-custom-row">
      <span className="nf-custom-label">{L("自定义", "Custom")}</span>
      <div className="nf-custom-box">
        <input
          type="text"
          inputMode="numeric"
          className="nf-custom-input"
          value={p.customDraft}
          placeholder={p.customPlaceholder ?? (p.isSentinel ? L("输入数值", "Enter value") : String(p.value))}
          aria-label={p.ariaLabel ? L(`${p.ariaLabel}自定义`, `Custom ${p.ariaLabel}`) : L("自定义数值", "Custom value")}
          onChange={(e) => p.onCustomChange(e.target.value)}
          onBlur={p.onCustomBlur}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              p.onCustomCommitClose();
            } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const mult = e.shiftKey ? 5 : 1;
              const dir = e.key === "ArrowUp" ? 1 : -1;
              const parsed = parseIntegerDraft(p.customDraft, { min: p.min, max: p.max, sentinel: p.sentinel });
              const base = parsed.ok ? parsed.value : p.value;
              const next = stepIntegerValue(base, dir * p.step * mult, { min: p.min, max: p.max, sentinel: p.sentinel });
              p.onCustomStep(next);
            }
          }}
        />
        {p.unit && <span className="nf-unit">{p.unit}</span>}
      </div>
    </div>
  );
}

function PresetNumberPopover(p: PresetNumberPopoverProps) {
  const { L } = useI18n();
  return createPortal(
    <div
      ref={p.popRef}
      className="nf-pop"
      role="dialog"
      aria-label={p.popTitle || p.ariaLabel || L("数值选择", "Choose value")}
      style={{ top: p.pos.top, left: p.pos.left }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {(p.popTitle || p.rangeHint) && (
        <div className="nf-pop-head">
          <span>{p.popTitle || ""}</span>
          <span>{p.rangeHint || ""}</span>
        </div>
      )}
      <div className="nf-presets">
        {p.presets.map((preset) => (
          <button
            key={preset.value}
            type="button"
            className={`nf-preset${p.value === preset.value ? " is-active" : ""}`}
            onClick={() => p.onSelectPreset(preset.value)}
          >
            <span>{preset.label}</span>
            {preset.sub && <span className="nf-preset-sub">{preset.sub}</span>}
          </button>
        ))}
      </div>
      {p.slider && (
        <input
          type="range"
          className="nf-range"
          min={p.slider.min}
          max={p.slider.max}
          step={p.slider.step ?? p.step}
          value={p.sliderVal}
          aria-label={p.popTitle || p.ariaLabel || L("滑杆调节", "Adjust slider")}
          onChange={(e) => p.onSliderChange(Number(e.target.value))}
          onPointerUp={p.onFlushSliderCommit}
          onKeyUp={p.onFlushSliderCommit}
          onBlur={p.onFlushSliderCommit}
        />
      )}
      <PresetNumberCustomRow {...p} />
    </div>,
    p.anchorEl?.closest("dialog") ?? document.body,
  );
}

function usePresetNumberController(args: {
  value: number;
  min?: number;
  max?: number;
  sentinel?: NumberFieldSentinel;
  disabled: boolean;
  onChange: (next: number) => void;
  onCommit?: (next: number) => void;
}) {
  const { value, min, max, sentinel, disabled, onChange, onCommit } = args;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [customDraft, setCustomDraft] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const sliderDirtyRef = useRef(false);
  const latestSliderRef = useRef(value);
  const escCancelRef = useRef(false);
  const customDirtyRef = useRef(false);
  const customDraftRef = useRef("");
  const isSentinel = Boolean(sentinel && value === sentinel.value);

  const syncPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popH = popRef.current?.offsetHeight || POPOVER_EST_HEIGHT;
    const next = computePopoverPosition(rect, POPOVER_WIDTH, popH, { width: window.innerWidth, height: window.innerHeight });
    setPos({ top: next.top, left: next.left });
  }, []);

  const commitDraftValue = useCallback(
    (raw: string) => {
      const parsed = parseIntegerDraft(raw, { min, max, sentinel });
      if (parsed.ok && parsed.value !== value) {
        onChange(parsed.value);
        onCommit?.(parsed.value);
      }
      return parsed;
    },
    [max, min, onChange, onCommit, sentinel, value],
  );

  usePresetPopoverDismiss({ open, triggerRef, popRef, customDirtyRef, customDraftRef, escCancelRef, syncPosition, commitDraftValue, setOpen });

  const openPopover = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    escCancelRef.current = false;
    sliderDirtyRef.current = false;
    customDirtyRef.current = false;
    latestSliderRef.current = value;
    const initDraft = isSentinel ? "" : String(value);
    customDraftRef.current = initDraft;
    setCustomDraft(initDraft);
    setOpen(true);
  };

  const commitCustomDraft = (closeAfter: boolean) => {
    if (escCancelRef.current) {
      escCancelRef.current = false;
      return;
    }
    customDirtyRef.current = false;
    const parsed = commitDraftValue(customDraft);
    const nextStr = parsed.ok
      ? sentinel && parsed.value === sentinel.value
        ? ""
        : String(parsed.value)
      : isSentinel
        ? ""
        : String(value);
    customDraftRef.current = nextStr;
    setCustomDraft(nextStr);
    if (closeAfter) {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const flushSliderCommit = () => {
    if (!sliderDirtyRef.current) return;
    sliderDirtyRef.current = false;
    onCommit?.(latestSliderRef.current);
  };

  return {
    open, setOpen, pos, customDraft, setCustomDraft, triggerRef, popRef,
    sliderDirtyRef, latestSliderRef, customDirtyRef, customDraftRef,
    isSentinel, openPopover, commitCustomDraft, flushSliderCommit,
  };
}

function PresetNumberField(props: PresetNumberFieldProps) {
  const { value, onChange, onCommit, presets, min, max, step = 1, unit, sentinel, slider, variant = "card", size = "md", disabled = false } = props;
  const ctrl = usePresetNumberController({ value, min, max, sentinel, disabled, onChange, onCommit });
  const triggerDisplay = formatNumberTrigger(value, { sentinel, unit });
  const triggerCls = [
    "nf-trigger",
    size === "sm" ? "is-sm" : "",
    variant === "recessed" ? "is-recessed" : "",
    variant === "inset" ? "is-inset" : "",
    ctrl.open ? "is-open" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const sliderVal = slider ? (ctrl.isSentinel ? slider.min : clampNumber(value, slider.min, slider.max)) : value;

  return (
    <>
      <button
        ref={ctrl.triggerRef}
        type="button"
        className={triggerCls}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={ctrl.open}
        aria-label={props.ariaLabel}
        title={props.title}
        onClick={ctrl.openPopover}
      >
        <span>{triggerDisplay.text}</span>
        {triggerDisplay.showUnit && <span className="nf-unit">{unit}</span>}
        <span className="nf-caret" aria-hidden="true">
          <ChevronDown size={12} />
        </span>
      </button>

      {ctrl.open && (
        <PresetNumberPopover
          popRef={ctrl.popRef}
          anchorEl={ctrl.triggerRef.current}
          pos={ctrl.pos}
          popTitle={props.popTitle}
          rangeHint={props.rangeHint}
          ariaLabel={props.ariaLabel}
          presets={presets}
          value={value}
          slider={slider}
          sliderVal={sliderVal}
          step={step}
          min={min}
          max={max}
          sentinel={sentinel}
          unit={unit}
          isSentinel={ctrl.isSentinel}
          customDraft={ctrl.customDraft}
          customPlaceholder={props.customPlaceholder}
          onSelectPreset={(next) => {
            onChange(next);
            onCommit?.(next);
            ctrl.setOpen(false);
            ctrl.triggerRef.current?.focus();
          }}
          onSliderChange={(next) => {
            ctrl.sliderDirtyRef.current = true;
            ctrl.latestSliderRef.current = next;
            ctrl.setCustomDraft(String(next));
            onChange(next);
          }}
          onFlushSliderCommit={ctrl.flushSliderCommit}
          onCustomChange={(next) => {
            ctrl.customDirtyRef.current = true;
            ctrl.customDraftRef.current = next;
            ctrl.setCustomDraft(next);
          }}
          onCustomBlur={() => ctrl.commitCustomDraft(false)}
          onCustomCommitClose={() => ctrl.commitCustomDraft(true)}
          onCustomStep={(next) => {
            ctrl.setCustomDraft(sentinel && next === sentinel.value ? "" : String(next));
            onChange(next);
            onCommit?.(next);
          }}
        />
      )}
    </>
  );
}

function PlainNumberField({
  id,
  value,
  onChange,
  onCommit,
  min = 0,
  max,
  step = 0.01,
  decimals = 2,
  prefix,
  unit,
  placeholder,
  fullWidth = false,
  disabled = false,
  ariaLabel,
  title,
}: PlainNumberFieldProps) {
  return (
    <div className={`nf-plain${fullWidth ? " is-full" : ""}`} title={title}>
      {prefix && <span className="nf-prefix">{prefix}</span>}
      <input
        id={id}
        type="text"
        inputMode="decimal"
        className="nf-plain-input"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(sanitizeDecimalInput(e.target.value))}
        onBlur={() => onCommit?.(value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.currentTarget.blur();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const mult = e.shiftKey ? 5 : 1;
            const dir = e.key === "ArrowUp" ? 1 : -1;
            const next = stepDecimalDraft(value, dir * step * mult, { min, max, decimals });
            onChange(next);
          }
        }}
      />
      {unit && <span className="nf-unit">{unit}</span>}
    </div>
  );
}

export function NumberField(props: NumberFieldProps) {
  if (props.presets && props.presets.length > 0) {
    return <PresetNumberField {...props} />;
  }
  return <PlainNumberField {...(props as PlainNumberFieldProps)} />;
}
