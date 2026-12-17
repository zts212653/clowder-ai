import { defineShellCopy } from '../components/shell/shell-copy';

export const apiClientCopy = defineShellCopy({
  zh: {
    connectionTitle: '后端连接异常',
    connectionRecoveredTitle: '后端连接已恢复',
    connectionMessage: '未能取得后端响应，请检查服务并刷新确认操作结果。',
    connectionReadMessage: '暂时未能读取数据，请检查服务并重试。',
    sessionTitle: '会话恢复失败',
    sessionMessage: '登录态没有自动恢复成功。请稍后重试；如果仍无响应，再刷新页面。',
  },
  en: {
    connectionTitle: 'Backend connection problem',
    connectionRecoveredTitle: 'Backend connection restored',
    connectionMessage:
      'No response was received. Check the service and refresh to confirm the result of your operation.',
    connectionReadMessage: 'The data could not be loaded. Check the service and try again.',
    sessionTitle: 'Session recovery failed',
    sessionMessage:
      'Your session could not be restored. Try again shortly; if there is still no response, refresh the page.',
  },
});
