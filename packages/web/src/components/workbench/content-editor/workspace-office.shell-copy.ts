import { defineShellCopy } from '@/components/shell/shell-copy';

export const workspaceOfficeCopy = defineShellCopy(
  {
    zh: {
      reopen: '重新打开',
      copyNotice: '编辑保存在协作文档中，原文件不会自动改变。',
      openedVersion: (revision: number) => `打开时为第 ${revision} 版。`,
      copyVersion: (revision: number | null) => (revision ? `协作副本 · 打开时第 ${revision} 版` : '协作副本'),
      copyInfo: '副本说明',
      status: '协作文档状态',
      opening: '正在打开文档…',
      collaborate: '在 GenOffice 中协作',
      unavailable: '文档暂时无法打开。请确认文件仍在工作区，或稍后重试。',
      firstOpen: '首次打开会导入这份文件；再次打开会恢复已保存的协作版本。',
      retry: '重试',
      openSaved: '打开协作版本',
      settings: '打开插件设置',
      reopenTitle: '打开已保存的版本？',
      reopenWarning: '当前编辑器中未保存的修改会被丢弃。你可以先保留当前编辑，或明确丢弃修改后重新打开已保存的版本。',
      discardReopen: '丢弃修改并重新打开',
      keepCurrent: '保留当前编辑',
      errors: {
        plugin_not_installed: '先在插件设置中安装 GenOffice，再回来打开这份文档。',
        plugin_disabled: 'GenOffice 已安装。请在插件设置中启用，然后重试。',
        plugin_stopped: 'GenOffice 当前未运行。请在插件设置中修复或重新启用，然后重试。',
        provider_selection_required:
          '需要确认这份文档的编辑插件。请在插件设置中检查；若重装后无法打开，请装回原先已验证的插件包。',
        unsupported_format: '当前安装的编辑器还不支持这个格式。',
        identity_required: '请先登录，再打开文档。',
      },
    },
    en: {
      reopen: 'Reopen',
      copyNotice: 'Edits are saved in the collaborative document. The original file is not changed automatically.',
      openedVersion: (revision: number) => `Opened at version ${revision}.`,
      copyVersion: (revision: number | null) =>
        revision ? `Collaborative copy · Opened at version ${revision}` : 'Collaborative copy',
      copyInfo: 'About this copy',
      status: 'Collaborative document status',
      opening: 'Opening document…',
      collaborate: 'Collaborate in GenOffice',
      unavailable: 'The document could not be opened. Check that it is still in the workspace or try again later.',
      firstOpen: 'The first open imports this file. Later opens restore the saved collaborative version.',
      retry: 'Retry',
      openSaved: 'Open collaborative version',
      settings: 'Open plugin settings',
      reopenTitle: 'Open the saved version?',
      reopenWarning:
        'Unsaved edits in the current editor will be discarded. Keep editing, or explicitly discard them to reopen the saved version.',
      discardReopen: 'Discard edits and reopen',
      keepCurrent: 'Keep current edits',
      errors: {
        plugin_not_installed: 'Install GenOffice in plugin settings, then open this document again.',
        plugin_disabled: 'GenOffice is installed. Enable it in plugin settings and try again.',
        plugin_stopped: 'GenOffice is not running. Repair or enable it in plugin settings and try again.',
        provider_selection_required:
          'Confirm the editor for this document in plugin settings. If reopening failed after a reinstall, reinstall the previously verified package.',
        unsupported_format: 'The installed editor does not support this format yet.',
        identity_required: 'Sign in before opening the document.',
      },
    },
  },
  { samples: { openedVersion: [[1], [7]], copyVersion: [[null], [1], [7]] } },
);
