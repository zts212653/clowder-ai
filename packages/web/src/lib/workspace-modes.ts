export const WORKSPACE_MODES = [
  'dev',
  'recall',
  'product-schedule',
  'schedule',
  'tasks',
  'team',
  'artifacts',
  'approval',
  'trajectory',
] as const;

export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];

export type WorkspaceModeGroup = 'work' | 'knowledge' | 'governance';

export interface WorkspaceModeMeta {
  label: string;
  description: string;
  group: WorkspaceModeGroup;
  searchTerms: string;
}

/**
 * Canonical display metadata for the Workspace launcher.
 *
 * Runtime identity remains WORKSPACE_MODES; consumers must iterate that tuple
 * instead of maintaining a second list of mode ids.
 */
export const WORKSPACE_MODE_META: Record<WorkspaceMode, WorkspaceModeMeta> = {
  dev: {
    label: '开发',
    description: '文件、变更、Git、终端与预览',
    group: 'work',
    searchTerms: 'files changes git terminal browser code 文件 变更 终端 浏览器',
  },
  recall: {
    label: '记忆',
    // F322 §0.5: this is the per-conversation 记忆 (what the cats used in THIS conversation); the world-level 记忆
    // page lives in the Café sidebar. The old line promised a "ledger" the panel does not show.
    description: '这条对话里猫用到的记忆',
    group: 'knowledge',
    searchTerms: 'memory recall ledger feed 记忆 账本',
  },
  'product-schedule': {
    label: 'Schedule',
    description: '工作安排、进展与成果',
    group: 'work',
    searchTerms: 'schedule deadline review entrusted 日程 截止 审阅 托付',
  },
  schedule: {
    label: '调度',
    description: '定时任务与后台运行',
    group: 'work',
    searchTerms: 'schedule cron timer 调度 定时',
  },
  tasks: {
    label: '毛线球',
    description: '这条对话的毛线球与状态',
    group: 'work',
    searchTerms: 'task tasks yarn ball plan backlog 毛线球 任务 计划',
  },
  team: {
    label: '猫猫团队',
    description: '成员能力、当前路由状态与协作偏好',
    group: 'work',
    searchTerms: 'team cats roster runtime routing availability preference 猫猫 团队 成员 路由 偏好',
  },
  artifacts: {
    label: '产物',
    description: '当前 thread 的共享交付物',
    group: 'knowledge',
    searchTerms: 'artifact output deliverable 产物 文件',
  },
  approval: {
    label: '审批',
    description: '等待你判断或授权的事项',
    group: 'governance',
    searchTerms: 'approval authorization review 审批 授权',
  },
  trajectory: {
    label: '轨迹',
    description: '逐轮查看猫猫 invocation 与工具现场',
    group: 'governance',
    searchTerms: 'trajectory invocation session tools raw 轨迹 会话 工具 异常',
  },
};

export function isWorkspaceMode(value: unknown): value is WorkspaceMode {
  return typeof value === 'string' && (WORKSPACE_MODES as readonly string[]).includes(value);
}
