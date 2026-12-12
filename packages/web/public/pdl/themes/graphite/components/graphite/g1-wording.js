/* 石墨 · 跟着数字变的几句话。
   文案包（i18n/<语言>/graphite.json）里的一句话只能填占位，写不了「是 0 就不说」。引擎的文案表允许一项是函数，这几句登记成函数：
   消息下面那句工具统计，默认主题是「工具调用 成功 2 · 失败 0 · 子代理 0」，每条消息都带着两个 0。
   石墨只说发生了的：「用了 2 次工具」，有失败、有子代理时才接着说。
   三句各是默认主题声明里的一段（片段 CHAT_META 的 chatMessage.process.sum / text / subagentCountSuffix），顺序和分隔照它拼 */
'use strict';
defineI18n('zh', { chatMessage: { process: {
  sum: function (tools) { return '用了 ' + tools + ' 次工具'; },
  text: function (failed) { return Number(failed) ? ' · ' + failed + ' 次失败' : ''; },
  subagentCountSuffix: function (subagents) { return Number(subagents) ? ' · ' + subagents + ' 个子代理' : ''; },
} } });
defineI18n('en', { chatMessage: { process: {
  sum: function (tools) { return tools + (Number(tools) === 1 ? ' tool call' : ' tool calls'); },
  text: function (failed) { return Number(failed) ? ' · ' + failed + ' failed' : ''; },
  subagentCountSuffix: function (subagents) { return Number(subagents) ? ' · ' + subagents + (Number(subagents) === 1 ? ' subagent' : ' subagents') : ''; },
} } });
