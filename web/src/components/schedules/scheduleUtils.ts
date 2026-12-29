import { isAgentReady, type Agent, type Locale, type Project, type Schedule, type ScheduleTopicMode } from "../../lib/api";
import { tr } from "../../lib/i18n";
import { DEFAULT_TIMEZONE, detectLocalTimezone } from "../../lib/scheduleCron";

export { humanizeCron } from "../../lib/scheduleCron";

export interface DraftState {
  isNew: boolean;
  id: string;
  name: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  checkCmd: string;
  checkTimeoutSec: number;
  agentIds: string[];
  projectPaths: string[];
  topicMode: ScheduleTopicMode;
  topicId: string;
  freshSession: boolean;
  silent: boolean;
  enabled: boolean;
}

export function formatCountdown(iso?: string, locale?: Locale): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const diffMin = Math.round((t - Date.now()) / 60000);
  if (diffMin <= 0) return tr("即将触发", "Due soon", locale);
  if (diffMin < 60) return tr(`${diffMin} 分钟后`, `in ${diffMin}m`, locale);
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return tr(`${diffHr} 小时后`, `in ${diffHr}h`, locale);
  const diffDay = Math.round(diffHr / 24);
  return tr(`${diffDay} 天后`, `in ${diffDay}d`, locale);
}

export function formatDateTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function tildePath(p: string): string {
  return p.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

export function scheduleToDraft(s: Schedule): DraftState {
  return {
    isNew: false,
    id: s.id,
    name: s.name,
    cronExpr: s.cronExpr,
    timezone: s.timezone || DEFAULT_TIMEZONE,
    prompt: s.prompt,
    checkCmd: s.checkCmd ?? "",
    checkTimeoutSec: s.checkTimeoutSec && s.checkTimeoutSec > 0 ? s.checkTimeoutSec : 30,
    agentIds: [...(s.agentIds ?? [])],
    projectPaths: [...(s.projectPaths ?? [])],
    topicMode: s.topicMode === "new" ? "new" : "reuse",
    topicId: s.topicId ?? "",
    freshSession: s.freshSession,
    silent: Boolean(s.silent),
    enabled: s.enabled,
  };
}

export function createEmptyDraft(agents: Agent[], projects: Project[]): DraftState {
  const firstAvail = agents.find((a) => isAgentReady(a));
  return {
    isNew: true,
    id: "__new__",
    name: "",
    cronExpr: "0 3 * * *",
    timezone: detectLocalTimezone(),
    prompt: "",
    checkCmd: "",
    checkTimeoutSec: 30,
    agentIds: firstAvail ? [firstAvail.id] : [],
    projectPaths: projects[0]?.path ? [projects[0].path] : [],
    topicMode: "reuse",
    topicId: "",
    freshSession: true,
    silent: false,
    enabled: true,
  };
}

export function statusDotClass(s: Schedule): string {
  if (s.lastStatus === "running") return "sched-dot is-running";
  if (!s.enabled) return "sched-dot";
  if (s.lastStatus === "error" || s.lastCheckStatus === "error") return "sched-dot is-error";
  return "sched-dot is-enabled";
}

export function buildScheduleSubtitle(
  draft: DraftState | null,
  selectedSchedule: Schedule | null,
  L: (zh: string, en: string) => string,
  resolvedLocale?: Locale,
): string {
  if (!draft) return "";
  if (draft.isNew) {
    return L(
      "填写规则后点击创建 · 休眠错过自动跳过",
      "Configure rules and create · Missed runs while asleep are skipped",
    );
  }
  if (selectedSchedule?.lastStatus === "running") {
    return L("成员正在执行本次定时任务…", "Members are running this scheduled task…");
  }
  if (selectedSchedule?.lastStatus === "error") {
    return (
      selectedSchedule.lastError ||
      L("上次执行出错，请进入对应话题查看", "Last run failed — open the topic for details")
    );
  }
  if (selectedSchedule?.lastCheckStatus === "error") {
    const at = selectedSchedule.lastCheckAt ? `${formatDateTime(selectedSchedule.lastCheckAt)} ` : "";
    const summary =
      selectedSchedule.lastCheckSummary ||
      L("请点击试跑检查排查脚本", "Click Test Check to debug the script");
    return L(`上次检查 ${at}异常 · ${summary}`, `Last check ${at}error · ${summary}`);
  }
  if (!draft.enabled) return L("当前已暂停", "Paused");
  if (selectedSchedule?.lastStatus === "interrupted") {
    const at = selectedSchedule.lastRunAt ? `${formatDateTime(selectedSchedule.lastRunAt)} ` : "";
    return L(
      `上次触发 ${at}已中断 · 将按计划继续下次执行`,
      `Last run ${at}interrupted · next run will proceed as scheduled`,
    );
  }
  const parts: string[] = [];
  const hasCheck = Boolean(draft.checkCmd.trim());
  if (hasCheck && selectedSchedule?.lastCheckAt) {
    const label =
      selectedSchedule.lastCheckStatus === "matched"
        ? L("已命中", "matched")
        : selectedSchedule.lastCheckStatus === "skipped"
          ? L("未命中", "skipped")
          : L("已检查", "checked");
    parts.push(
      L(
        `上次检查 ${formatDateTime(selectedSchedule.lastCheckAt)}（${label}）`,
        `Last check ${formatDateTime(selectedSchedule.lastCheckAt)} (${label})`,
      ),
    );
  }
  if (selectedSchedule?.lastRunAt && hasCheck) {
    parts.push(
      L(
        `上次唤醒 ${formatDateTime(selectedSchedule.lastRunAt)}`,
        `Last triggered ${formatDateTime(selectedSchedule.lastRunAt)}`,
      ),
    );
  }
  if (selectedSchedule?.nextRunAt) {
    const nextAt = formatDateTime(selectedSchedule.nextRunAt);
    const cd = formatCountdown(selectedSchedule.nextRunAt, resolvedLocale);
    parts.push(
      hasCheck
        ? L(`下次检查 ${nextAt}（${cd}）`, `Next check ${nextAt} (${cd})`)
        : L(`下次触发 ${nextAt}（${cd}）`, `Next run ${nextAt} (${cd})`),
    );
  }
  if (parts.length === 0) return L("休眠错过自动跳过", "Missed runs while asleep are skipped");
  return parts.join(" · ");
}
