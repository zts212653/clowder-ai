import { Play, Terminal, X } from "lucide-react";
import type { ScheduleCheckResult } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { NumberField } from "../../ui/NumberField";
import { tildePath, type DraftState } from "./scheduleUtils";

export interface ScheduleCheckCardProps {
  draft: DraftState;
  testingCheck: boolean;
  runningNow: boolean;
  testResult: ScheduleCheckResult | null;
  testResultFromRun: boolean;
  onChangeTimeout: (next: number) => void;
  onCommitTimeout: (next: number) => void;
  onChangeCmd: (cmd: string) => void;
  onFlushText: () => void;
  onTestCheck: () => void;
  onRemoveCheck: () => void;
  onSkipCheckAndRun: () => void;
  onDismissResult: () => void;
}

function ScheduleCheckResultBox({
  testResult,
  testResultFromRun,
  isNewDraft,
  runningNow,
  onSkipCheckAndRun,
  onDismissResult,
}: {
  testResult: ScheduleCheckResult;
  testResultFromRun: boolean;
  isNewDraft: boolean;
  runningNow: boolean;
  onSkipCheckAndRun: () => void;
  onDismissResult: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="sched-inset-div" />
      <div className="sched-check-result">
        <div className="sched-check-result-head">
          <span
            className={`sched-dot${
              testResult.status === "matched"
                ? " is-enabled"
                : testResult.status === "error"
                  ? " is-error"
                  : ""
            }`}
          />
          <span className={`sched-check-result-status${testResult.status === "error" ? " is-error" : ""}`}>
            {testResult.status === "matched"
              ? L("命中条件（将唤醒成员）", "Condition matched (will trigger)")
              : testResult.status === "skipped"
                ? L("未命中条件（静默跳过）", "Not matched (skipped silently)")
                : testResult.timedOut
                  ? L("检查超时（将交成员排查）", "Check timed out (will wake member to repair)")
                  : L("脚本异常（将交成员排查）", "Script error (will wake member to repair)")}
          </span>
          <span className="sched-check-result-meta">
            exit {testResult.exitCode} · {testResult.durationMs}ms
            {testResult.workingDir ? ` · ${tildePath(testResult.workingDir)}` : ""}
          </span>
          <div className="sched-check-result-actions">
            {testResultFromRun && !isNewDraft && testResult.status !== "matched" && (
              <button type="button" className="sched-link" disabled={runningNow} onClick={onSkipCheckAndRun}>
                {L("跳过条件直接唤醒", "Skip check & run")}
              </button>
            )}
            <button
              type="button"
              className="sched-path-del"
              aria-label={L("关闭试跑结果", "Dismiss check result")}
              onClick={onDismissResult}
            >
              <X size={13} />
            </button>
          </div>
        </div>
        {testResult.stdout && <pre className="sched-check-out">{testResult.stdout}</pre>}
        {testResult.stderr && <pre className="sched-check-out is-stderr">{testResult.stderr}</pre>}
        {!testResult.stdout && !testResult.stderr && testResult.summary && (
          <div className="sched-inset-hint">{testResult.summary}</div>
        )}
      </div>
    </>
  );
}

export function ScheduleCheckCard({
  draft,
  testingCheck,
  runningNow,
  testResult,
  testResultFromRun,
  onChangeTimeout,
  onCommitTimeout,
  onChangeCmd,
  onFlushText,
  onTestCheck,
  onRemoveCheck,
  onSkipCheckAndRun,
  onDismissResult,
}: ScheduleCheckCardProps) {
  const { L } = useI18n();

  return (
    <div className="sched-inset-group">
      <div className="sched-prompt-wrap">
        <div className="sched-prompt-head">
          <span className="sched-check-head-left">
            <Terminal size={12} />
            <span>{L("前置条件脚本", "Pre-flight Check Script")}</span>
            <span className="sched-inset-hint">
              {L(
                "退出码 0 唤醒并附输出 · 1 静默跳过 · 其他交成员排查",
                "Exit 0 to trigger with output · 1 to skip silently · other = wake member to fix",
              )}
            </span>
          </span>
          <div className="sched-check-head-actions">
            <div className="sched-timeout-field">
              <span>{L("超时", "Timeout")}</span>
              <NumberField
                value={draft.checkTimeoutSec}
                onChange={onChangeTimeout}
                onCommit={onCommitTimeout}
                presets={[
                  { value: 10, label: "10s" },
                  { value: 30, label: "30s" },
                  { value: 60, label: "60s" },
                  { value: 120, label: "120s" },
                ]}
                min={1}
                max={300}
                unit="s"
                popTitle={L("脚本超时时间", "Script timeout")}
                rangeHint={L("1–300 秒", "1–300 sec")}
                variant="inset"
                size="sm"
                ariaLabel={L("脚本超时秒数", "Script timeout in seconds")}
              />
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={testingCheck || !draft.checkCmd.trim()}
              onClick={onTestCheck}
            >
              <Play size={11} />
              <span>{testingCheck ? L("试跑中…", "Testing…") : L("试跑检查", "Test Check")}</span>
            </button>
            <button type="button" className="sched-link sched-link-muted" onClick={onRemoveCheck}>
              {L("移除", "Remove")}
            </button>
          </div>
        </div>
        <textarea
          className="sched-check-ta"
          value={draft.checkCmd}
          spellCheck={false}
          placeholder={L(
            "例：git fetch -q && git status -sb | grep -q behind\n命中后 stdout 会自动附给成员（也可在下方指令中用 {{check_output}} 指定位置）",
            "e.g. git fetch -q && git status -sb | grep -q behind\nOn match, stdout is passed to members (or use {{check_output}} in the prompt below)",
          )}
          onChange={(e) => onChangeCmd(e.target.value)}
          onBlur={onFlushText}
        />
      </div>

      {testResult && (
        <ScheduleCheckResultBox
          testResult={testResult}
          testResultFromRun={testResultFromRun}
          isNewDraft={draft.isNew}
          runningNow={runningNow}
          onSkipCheckAndRun={onSkipCheckAndRun}
          onDismissResult={onDismissResult}
        />
      )}
    </div>
  );
}
