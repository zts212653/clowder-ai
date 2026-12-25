import { X } from "lucide-react";
import { useState } from "react";
import type { UsageModelGroup, UsageModelPrice } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { NumberField } from "../../ui/NumberField";

export interface ModelPriceModalProps {
  model: UsageModelGroup;
  onClose: () => void;
  onSave: (price: UsageModelPrice | null) => void;
}

function parseNonNegativeNum(s: string) {
  const n = Number(s.trim());
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

interface ModelPriceFieldsProps {
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  onChangeInput: (v: string) => void;
  onChangeOutput: (v: string) => void;
  onChangeCacheRead: (v: string) => void;
  onChangeCacheWrite: (v: string) => void;
}

function ModelPriceFields({
  input,
  output,
  cacheRead,
  cacheWrite,
  onChangeInput,
  onChangeOutput,
  onChangeCacheRead,
  onChangeCacheWrite,
}: ModelPriceFieldsProps) {
  const { L } = useI18n();
  return (
    <div className="usage-form-grid">
      <div className="usage-field">
        <label htmlFor="up-in">{L("输入 (Input)", "Input")}</label>
        <NumberField id="up-in" prefix="$" step={0.01} min={0} fullWidth placeholder={L("例如 3.00", "e.g. 3.00")} value={input} onChange={onChangeInput} />
      </div>
      <div className="usage-field">
        <label htmlFor="up-out">{L("输出 (Output)", "Output")}</label>
        <NumberField id="up-out" prefix="$" step={0.01} min={0} fullWidth placeholder={L("例如 15.00", "e.g. 15.00")} value={output} onChange={onChangeOutput} />
      </div>
      <div className="usage-field">
        <label htmlFor="up-cr">{L("缓存读取 (Cache Read)", "Cache Read")}</label>
        <NumberField id="up-cr" prefix="$" step={0.01} min={0} fullWidth placeholder={L("留空默认输入 × 0.1", "Default: Input × 0.1")} value={cacheRead} onChange={onChangeCacheRead} />
      </div>
      <div className="usage-field">
        <label htmlFor="up-cw">{L("缓存写入 (Cache Write)", "Cache Write")}</label>
        <NumberField id="up-cw" prefix="$" step={0.01} min={0} fullWidth placeholder={L("留空默认输入 × 1.25", "Default: Input × 1.25")} value={cacheWrite} onChange={onChangeCacheWrite} />
      </div>
    </div>
  );
}

export function ModelPriceModal({ model, onClose, onSave }: ModelPriceModalProps) {
  const { L } = useI18n();
  const [input, setInput] = useState(String(model.price?.input ?? ""));
  const [output, setOutput] = useState(String(model.price?.output ?? ""));
  const [cacheRead, setCacheRead] = useState(String(model.price?.cacheRead ?? ""));
  const [cacheWrite, setCacheWrite] = useState(String(model.price?.cacheWrite ?? ""));

  return (
    <div className="modal-backdrop usage-modal-backdrop" onClick={onClose}>
      <div className="modal usage-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-title">{L("自定义模型单价", "Custom Model Pricing")}</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} />
          </button>
        </div>
        <div className="usage-modal-sub">
          {L("为 ", "Set USD per 1M token pricing for ")}
          <strong>{model.model}</strong>
          {L(
            " 设置每 100 万 Token 的美元价格（USD / 1M），保存后立即对全部历史记录生效。",
            ". Changes apply immediately to all historical records.",
          )}
        </div>
        <ModelPriceFields
          input={input}
          output={output}
          cacheRead={cacheRead}
          cacheWrite={cacheWrite}
          onChangeInput={setInput}
          onChangeOutput={setOutput}
          onChangeCacheRead={setCacheRead}
          onChangeCacheWrite={setCacheWrite}
        />
        <div className="usage-modal-foot">
          {model.priceSource === "custom" ? (
            <button type="button" className="btn" onClick={() => onSave(null)}>
              {L("恢复默认标价", "Reset to Default")}
            </button>
          ) : (
            <span />
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() =>
                onSave({
                  input: parseNonNegativeNum(input),
                  output: parseNonNegativeNum(output),
                  cacheRead: parseNonNegativeNum(cacheRead),
                  cacheWrite: parseNonNegativeNum(cacheWrite),
                })
              }
            >
              {L("保存单价", "Save Pricing")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
