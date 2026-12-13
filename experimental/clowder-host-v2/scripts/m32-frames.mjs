// UI-only revision of the two isolated exports. No runtime plugin sources are imported into the Host.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parse } from 'acorn';

const labels = new Map([
  ["链接已复制，可在浏览器打开。", "Link copied. Open it in your browser."],
  ["图片合计过大，请减少图片或裁剪后再添加", "Images are too large. Crop or remove some images."],
  ["留空时根据描述生成", "Generated from the description if left blank"],
  ["你希望增加什么功能？", "What feature would you like?"],
  ["简单说说遇到了什么问题，也可以只添加图片。", "Describe the problem or just add an image."],
  ["编辑正文", "Edit body"],
  ["预览正文", "Preview body"],
  ["复制标题", "Copy title"],
  ["复制报告正文", "Copy report"],
  ["已复制", "Copied"],
  ["草稿有更新，将自动保存", "Draft changed. Saving soon…"],
  ["正在保存草稿…", "Saving draft…"],
  ["[aria-label=\"报告正文预览\"]", "[aria-label=\"Report preview\"]"],
  ["草稿已保存，可从反馈记录继续", "Draft saved. Resume from History."],
  ["草稿已保存到反馈记录", "Draft saved in History"],
  ["已将已有报告和原话填入草稿", "Draft filled with the existing report and original messages."],
  ["已将原话和已有分析填入草稿", "Draft filled with original messages and previous analysis."],
  ["未命名会话", "Untitled chat"],
  ["Issue 链接已发回会话", "Issue link sent to chat"],
  ["把 Issue 链接发回会话", "Send issue link to chat"],
  ["复制会话链接", "Copy chat link"],
  ["反馈图片", "Feedback image"],
  ["复制图片", "Copy image"],
  ["图片已复制，可粘贴到 Issue 页面", "Image copied. Paste it into the issue."],
  ["下载发送副本", "Download submission copy"],
  ["已去除元数据的 PNG；这是自动提交的实际图片", "PNG with metadata removed. This copy is sent with automatic submissions."],
  ["下载原图", "Download original"],
  ["原图可能包含隐私元数据，自动提交不会上传原图", "Originals may contain private metadata. They are excluded from automatic submissions."],
  ["移除", "Remove"],
  ["最多 4 张 PNG/JPEG/WebP，单张不超过 4 MB", "Up to 4 PNG, JPEG or WebP files, 4 MB each."],
  ["发送图片总大小不能超过 8 MB，请减少图片或裁剪", "Submission copies exceed 8 MB. Crop or remove some images."],
  ["原图总大小不能超过 8 MB，请减少图片或裁剪", "Originals exceed 8 MB. Crop or remove some images."],
  ["此目标需要在网页手动创建。", "Create this issue manually in the browser."],
  ["。也可手动创建。", ". You can also submit manually."],
  ["请先检查提交方式，并确认完整内容和图片", "Review the submission method, complete report and images first."],
  ["操作未完成，草稿已保留", "Operation incomplete. Your draft was kept."],
  ["分析已在其他窗口变化，请重新打开检查。", "Analysis changed in another window. Reopen it to review."],
  ["已停止等待，草稿已保留。", "Stopped waiting. Draft kept."],
  ["请求已发送，等待 Agent 开始分析", "Request sent. Waiting for the agent to start."],
  ["暂时无法获取进展，正在重试；原分析不会重复发起。", "Unable to fetch progress. Retrying without restarting analysis."],
  ["核对内容", "Review"],
  ["报告", "Report"],
  ["截图与提交", "Screenshots and submit"],
  ["提交", "Submit"],
  ["检查截图", "Review screenshots"],
  ["检查报告", "Review report"],
  ["截图", "Screenshots"],
  ["返回报告", "Back to report"],
  ["返回截图与提交", "Back to screenshots and submission"],
  ["图片已复制", "Image copied"],
  ["移除截图", "Remove screenshot"],
  ["浏览截图", "Browse screenshots"],
  ["上一张", "Previous"],
  ["下一张", "Next"],
  ["Issue 标题", "Issue title"],
  ["报告正文", "Report body"],
  ["公开可见", "Public"],
  ["私有", "Private"],
  ["可见性未知", "Visibility unknown"],
  ["提交信息", "Submission details"],
  ["提交目标", "Destination"],
  ["反馈目标", "Feedback destination"],
  ["使用已配置的 GitHub 令牌", "Using configured GitHub token"],
  ["未找到 GitHub CLI。可先配置令牌，或安装并登录 GitHub CLI。", "GitHub CLI was not found. Configure a token or install the CLI and sign in."],
  ["也可在本机终端运行 gh auth login，登录后回来重新检查。", "You can run gh auth login in a local terminal, then check again here."],
  ["GitHub CLI 登录未获接受。可用 gh auth login 重新登录。", "GitHub CLI authorization failed. Sign in again with gh auth login."],
  ["登录 GitHub CLI 或配置访问令牌即可自动提交。", "Sign in to GitHub CLI or configure an access token to submit automatically."],
  ["自动提交需要访问令牌。", "Automatic submission requires an access token."],
  ["当前凭据未获接受，请更新后重试。", "Credentials rejected. Update them and retry."],
  ["配置", "Configure"],
  ["更新", "Update"],
  ["重新检查", "Check again"],
  ["截图可能含有个人信息，默认不发送。Issue 创建后可选择上传。", "Screenshots can contain personal information. They are excluded by default. Choose which ones to upload after creating the issue."],
  ["报告有改动，保存后可重新检查自动提交条件。", "The report changed. Save it to check automatic submission again."],
  ["保存并检查", "Save and check"],
  ["在浏览器打开目标地址后，请粘贴报告和截图并提交。", "Open the destination in a browser, paste the report and images, then submit."],
  ["提交结果待核对。核对操作不会重新提交。", "Submission awaiting verification. Checking will not resubmit."],
  ["复制待核验的 Issue 链接", "Copy unverified issue link"],
  ["正在提交并核验回执…", "Submitting and verifying receipt…"],
  ["草稿包含我的原话和已有分析", "This draft contains my original messages and previous analysis"],
  ["复制手动创建链接", "Copy manual submission link"],
  ["提交正文", "Submit report"],
  ["保留回执，返回编辑", "Keep receipt and edit"],
  ["核对提交结果", "Verify submission"],
  ["返回填写", "Back to form"],
  ["下一步：截图与提交", "Next · Screenshots and submit"],
  ["下一步：提交", "Next · Submit"],
  ["补充截图（可选）", "Add screenshots (optional)"],
  ["截图可能含有个人信息。请检查后再上传，所选截图会公开显示在此 Issue 的评论中。", "Screenshots can contain personal information. Review them before posting in a public comment on this issue."],
  ["截图可能含有个人信息。请检查后再上传，所选截图将添加到此 Issue 的评论中。", "Screenshots can contain personal information. Review them before posting in an issue comment."],
  ["返回选图", "Back to selection"],
  ["截图预览", "Preview screenshot"],
  ["移出候选", "Remove from list"],
  ["上次上传结果待核对。若已在原 Issue 确认没有这批截图，可重新选择。", "Verify the previous upload. If these screenshots are missing from the issue, select them again."],
  ["核对截图上传结果", "Verify upload"],
  ["确认未上传，重新选择", "Confirm missing and reselect"],
  ["旧版截图上传记录待核对。请查看原 Issue 的评论。", "Check comments on the original issue to verify older uploads."],
  ["我已核对旧版截图", "I checked the previous screenshots"],
  ["选择本地图片", "Choose images"],
  ["最多保留 4 张截图，可先移出不需要的候选。", "Keep up to 4 screenshots. Remove unneeded ones first."],
  ["请选择单张不超过 4 MB 的图片。", "Choose an image up to 4 MB."],
  ["上传所选截图", "Upload selected screenshots"],
  ["Issue 已创建", "Issue created"],
  ["反馈记录", "History"],
  ["关联已有会话", "Link a chat"],
  ["会话中的反馈", "Chat feedback"],
  ["分析结果", "Analysis results"],
  ["问题反馈", "Report a problem"],
  ["描述问题，图片可选。", "Describe the issue. Images are optional."],
  ["草稿、分析和投递进度都在这里。", "Your drafts, analysis and submission updates appear here."],
  ["投递时的报告", "Submitted report"],
  ["补充截图", "Add screenshots"],
  ["填写问题", "Describe"],
  ["分析与脱敏", "Analyze and redact"],
  ["检查与提交", "Review and submit"],
  ["反馈完成", "Feedback complete"],
  ["新建反馈", "New feedback"],
  ["另存为新草稿", "Save as a new draft"],
  ["草稿已删除", "Draft deleted"],
  ["刷新记录", "Refresh history"],
  ["保存草稿", "Save draft"],
  ["直接反馈", "Skip to review"],
  ["在原会话分析", "Analyze in chat"],
  ["生成分析报告", "Generate report"],
  ["查看本条分析报告", "View analysis report"],
  ["本页没有匹配的会话。", "No matching chats on this page."],
  ["按标题筛选本页会话", "Filter by title"],
  ["筛选本页会话", "Filter chats on this page"],
  ["返回反馈", "Back to feedback"],
  ["更早的会话", "Earlier chats"],
  ["这条原话的预览已截断。", "The original message preview was truncated."],
  ["尚未投递", "Not submitted"],
  ["我的原话", "My messages"],
  ["这一页没有你的文字，可查看更早的消息。", "No messages from you on this page. Try earlier messages."],
  ["已有分析", "Previous analysis"],
  ["用作反馈草稿", "Use as a draft"],
  ["可结合同会话的近期分析整理这页原话。", "Include recent analysis from this chat to summarize these messages."],
  ["这一页没有可用的成员回复。", "No member replies on this page."],
  ["更早的消息", "Earlier messages"],
  ["总结优先使用本页脱敏原话，整理成员可能连接云端模型。", "Summaries prioritize redacted messages on this page. The agent may use a cloud model."],
  ["选择其他会话", "Choose another chat"],
  ["解除关联", "Unlink"],
  ["关联此会话", "Link this chat"],
  ["总结并填入", "Summarize into draft"],
  ["原会话没有可接收分析请求的成员。可回到原会话加入成员，或跳过分析直接反馈。", "No member in this chat can analyze the report. Add a member or skip analysis."],
  ["还没有可用的分析成员，请先在宿主设置中配置 Agent Client。也可以跳过分析，直接反馈。", "No agent is available. Configure a client in settings or skip analysis."],
  ["分析上下文已改变，需要重新分析。现有正文会保留，便于继续编辑。", "The context changed. Run analysis again. Your current text is saved for editing."],
  ["跳过分析", "Skip analysis"],
  ["准备分析材料", "Prepare materials"],
  ["原会话成员", "Original chat member"],
  ["已选成员", "Selected member"],
  ["版本和功能建议", "Version and feature request"],
  ["版本、问题描述及近期错误线索", "Version, issue description and recent error hints"],
  ["仅生成报告，不执行修复或创建 Issue。完成后会再次脱敏，并展示完整标题和正文供你检查。", "Only a report will be generated. No fixes or issue creation. The title and body are redacted again for review."],
  ["查看将发送的脱敏材料", "Review redacted materials"],
  ["脱敏分析材料", "Redacted materials"],
  ["完成后会自动展示报告，可关闭面板稍后回来。", "The report appears when ready. You can close the panel and return later."],
  ["复制原会话链接", "Copy original chat link"],
  ["复制分析会话链接", "Copy analysis link"],
  ["Client 需要处理，请打开分析对话。", "The client needs attention. Open the analysis chat."],
  ["停止等待，保留草稿", "Stop waiting and keep draft"],
  ["已停止等待；这不会强制终止 Client，可打开分析对话查看。", "Stopped waiting. The client may still be running. Check the analysis chat."],
  ["返回关联会话", "Back to linked chat"],
  ["重新总结", "Summarize again"],
  ["更改分析设置", "Analysis settings"],
  ["重新准备材料", "Prepare again"],
  ["开始分析", "Start analysis"],
  ["返回反馈草稿", "Back to draft"],
  ["这条反馈没有正文。", "No report body."],
  ["返回记录", "Back to history"],
  ["返回投递报告", "Back to report"],
  ["继续反馈", "More feedback"],
  ["完成", "Done"],
  ["草稿", "Draft"],
  ["正在准备分析", "Preparing analysis"],
  ["待开始分析", "Ready to start"],
  ["等待分析", "Waiting"],
  ["分析中", "Analyzing"],
  ["分析需要处理", "Needs attention"],
  ["待投递", "Ready to submit"],
  ["待网页提交", "Awaiting web submission"],
  ["正在投递", "Submitting"],
  ["投递结果待核对", "Check submission"],
  ["附件上传中断", "Upload interrupted"],
  ["已投递", "Submitted"],
  ["分析失败", "Analysis failed"],
  ["分析已中断", "Analysis interrupted"],
  ["已停止等待", "Stopped waiting"],
  ["状态暂不可用", "Status unavailable"],
  ["已保留旧回执", "Previous receipt kept"],
  ["还没有反馈记录", "No feedback yet"],
  ["新建一条反馈后，草稿、分析和投递进度都会保存在这里。", "Create feedback to save drafts, analysis and submission progress here."],
  ["请核对截图", "Check screenshots"],
  ["分析完成 · 待投递", "Analyzed · Ready to submit"],
  ["待查看", "Review"],
  ["功能建议", "Feature request"],
  ["历史记录", "Past record"],
  ["确认删除草稿", "Confirm draft deletion"],
  ["删除此草稿？", "Delete this draft?"],
  ["取消", "Cancel"],
  ["确认删除", "Confirm deletion"],
  ["查看分析结果", "View results"],
  ["查看反馈", "View feedback"],
  ["继续填写", "Resume draft"],
  ["继续投递", "Continue submission"],
  ["核对结果", "Check result"],
  ["查看进度", "View progress"],
  ["复制 Issue 链接", "Copy issue link"],
  ["删除草稿", "Delete draft"],
  ["反馈类型", "Feedback type"],
  ["描述", "Description"],
  ["＋ 添加图片", "＋ Add images"],
  ["添加图片", "Add images"],
  ["可粘贴截图，也可选择本地图片。", "Paste a screenshot or choose local images."],
  ["请勿填写密码或令牌；截图不会交给模型。", "Do not include passwords or tokens. Screenshots stay out of model inputs."],
  ["分析成员", "Agent"],
  ["由谁来分析？", "Who should analyze this?"],
  ["选好分析成员和项目，再检查将发送的脱敏材料。", "Choose a member and project, then review the redacted materials."],
  ["相关项目目录（可选）", "Project folder (optional)"],
  ["相关项目目录", "Project folder"],
  ["留空使用当前实例的项目", "Leave blank to use the current project"],
  ["操作超时。提交结果可能待核对，请重新打开检查状态。", "Operation timed out. Reopen the panel to verify submission."],
  ["反馈操作未完成", "Feedback operation incomplete"],
  ["反馈面板收到无效响应", "Invalid feedback response"],
  ["图片尺寸过大，请下载原图后上传", "Image too large. Download and upload the original."],
  ["图片无法复制，请下载后上传", "Unable to copy the image. Download it and upload it instead."],
  ["图片无法解码，请重新导出截图", "Cannot decode image. Export the screenshot again."],
  ["图片尺寸过大，请先裁剪", "Image dimensions too large. Crop the image first."],
  ["PNG 发送副本超过 4 MB，请先裁剪", "The PNG copy exceeds 4 MB. Crop the image first."],
  ["报告正文预览", "Report preview"],
  ["阅读报告正文", "Read report"],
  ["报告翻页", "Report pagination"],
  ["上一页", "Previous"],
  ["下一页", "Next"],
  ["完整报告", "Full report"],
]);
const templates = new Map([
  ["草稿暂未保存：{}", "Draft not saved yet · {}"],
  ["关联会话 · {}", "Linked chat · {}"],
  ["截图 {}", "Screenshot {}"],
  ["移除第 {} 张图片", "Remove image {}"],
  ["已等待 {} 秒{}。完成后会自动展示报告，可关闭面板稍后回来。", "Waited {} seconds{}. The report appears when ready. You can close this panel and return later."],
  [" · 已收到 {} 字回复", " · Received {} characters"],
  ["截图（{}）", "Screenshots ({})"],
  ["查看第 {} 张截图", "View screenshot {}"],
  ["截图 {} / {}", "Screenshot {} / {}"],
  ["使用 GitHub CLI（@{}）", "Using GitHub CLI (@{})"],
  ["打开设置 → 插件 → 问题反馈，{} {} 访问令牌。草稿会自动保存。", "Open Settings → Plugins → Feedback. {} the {} access token. Drafts save automatically."],
  ["我已检查报告，同意将正文提交至「{}」", "I reviewed the report and authorize submission to “{}”"],
  ["预览截图 {}", "Preview screenshot {}"],
  ["截图 {} 已上传", "Uploaded screenshot {}"],
  ["选择截图 {}", "Select screenshot {}"],
  ["上传所选截图（{}）", "Upload selected screenshots ({})"],
  ["请在设置 → 插件 → 问题反馈中更新 {} 访问令牌，再从反馈记录打开这条 Issue 补充截图。", "Update the {} access token in Settings → Plugins → Feedback. Reopen this issue from History to add screenshots."],
  ["复制 Issue #{} 链接", "Copy issue #{} link"],
  ["会话：{}", "Chat · {}"],
  ["历史反馈（{}）", "Previous feedback ({})"],
  ["更多原话（{}）", "More messages ({})"],
  ["正在由 {} 根据你提供的文字和已有分析整理草稿。", "{} is preparing a draft using your messages and previous analysis."],
  ["分析成员：{} · {}。{}先在本地脱敏，再交给该成员分析；如其模型在云端，脱敏材料会发送到该模型。截图不交给模型。", "Agent · {}{}. {} will be redacted locally before analysis. Redacted materials are sent to the model if it runs in the cloud. Screenshots are excluded."],
  ["关闭前自动保存不可用，请更新宿主：{}", "Cannot save before closing. Update the host · {}"],
  ["将在「{}」继续分析，并使用该会话的项目。", "Continue analysis in “{}” using its project."],
  ["第 {} / {} 页", "Page {} / {}"],
]);

const marker = '// Clowder frame locale bindings\n';
const root = fileURLToPath(new URL('../.vendor-plugins-src/m32/packages/', import.meta.url));
const parseModule = source => parse(source, { ecmaVersion: 'latest', sourceType: 'module' });

function replaceOnce(source, old, replacement) {
  if (!source.includes(old)) throw Error('Frame source changed at ' + old.slice(0, 90));
  return source.replace(old, () => replacement);
}

// Only use options carried by the existing source/channel/nonce-checked theme message.
function receiveOptions(data) {
  const root = document.documentElement;
  const lang = data.lang === 'en' || data.locale === 'en' ? 'en' : 'zh-CN';
  const canSend = String(data.canSend === true);
  if (lang === root.lang && canSend === root.dataset.canSend) return;
  root.lang = lang;
  root.dataset.canSend = canSend;
  window.dispatchEvent(new Event('clowder-frame-options'));
}

function bridge(source) {
  return replaceOnce(source, 'applyTheme(data);', 'applyTheme(data); receiveOptions(data);') +
    '\n' + receiveOptions.toString() + '\n';
}

// Localize source literals at the presentation boundary. Never walk or translate
// rendered DOM text, input values, report bodies, user-supplied titles or error payloads.
function feedback(source, file) {
  if (file === 'form.js') {
    source = replaceOnce(source, 'invalidate();render();', `invalidate();render();
      document.querySelector('input[name="feedback-kind"]:checked')?.focus({preventScroll:true});`);
    source = replaceOnce(source, 'text:`${value.label} · ${value.model}`', "text:[value.label,value.model].filter(Boolean).join(' · ')");
  }
  if (file === 'history.js') {
    source = replaceOnce(source, 'const labels={', 'const labels=()=>({');
    source = replaceOnce(source, '};\nexport function feedbackHistory', '});\nexport function feedbackHistory');
    source = replaceOnce(source, 'labels[item.status]', 'labels()[item.status]');
  }
  const changes = [];
  const choose = (node, zh, en) => {
    changes.push({ start: node.start, end: node.end, text: '(frameEnglish()?' + JSON.stringify(en) + ':' + JSON.stringify(zh) + ')' });
  };
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string' && labels.has(node.value)) {
      choose(node, node.value, labels.get(node.value));
    }
    if (node.type === 'TemplateLiteral') {
      const key = node.quasis.map(q => q.value.raw).join('{}');
      const text = templates.get(key);
      if (text) {
        const chunks = text.split('{}');
        if (chunks.length !== node.quasis.length) throw Error('Unexpected template placeholders');
        node.quasis.forEach((q, index) => {
          if (q.value.raw === chunks[index]) return;
          const local = JSON.stringify(q.value.cooked);
          const translated = JSON.stringify(chunks[index]);
          changes.push({ start: q.start, end: q.end, text: '${frameEnglish()?' + translated + ':' + local + '}' });
        });
      }
    }
    Object.values(node).forEach(walk);
  }
  walk(parseModule(source));
  for (const { start, end, text } of changes.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + text + source.slice(end);
  }
  if (file === 'bridge.js') {
    return bridge(source) + "export function frameEnglish() { return document.documentElement.lang === 'en'; }\n";
  }
  if (file === 'main.js') {
    source = replaceOnce(source, "client?.model ?? ''", "client?.model ? ' · ' + client.model : ''");
    source = replaceOnce(source, '${frameEnglish()?"":" · "}', '');
    source += `
window.addEventListener('clowder-frame-options', () => {
  document.title = frameEnglish() ? 'Feedback' : '问题反馈';
  const before = document.activeElement;
  const position = before?.selectionStart;
  const end = before?.selectionEnd;
  render();
  const field = before?.id && document.getElementById(before.id);
  if (field) {
    field.focus({ preventScroll:true });
    if (position != null) field.setSelectionRange(position, end);
  }
});
`;
  }
  return "import { frameEnglish } from './bridge.js';\n" + source;
}

function voucherOptions() {
  const en = document.documentElement.lang === 'en';
  const pick = (zh, english) => en ? english : zh;
  const node = selector => document.querySelector(selector);
  document.title = pick('PaaS 彩蛋工作台', 'PaaS workbench');
  node('.workbench-toolbar h1').textContent = pick('入席凭证', 'Voucher');
  history.setAttribute('aria-label', pick('选择历史凭证', 'Voucher history'));
  node('.workbench-stage').setAttribute('aria-label', pick('凭证预览', 'Preview'));
  refresh.textContent = pick('更新凭证', 'Refresh');
  node('#personalize summary').textContent = pick('编辑凭证样式', 'Customize voucher');
  recipient.parentElement.firstChild.nodeValue = pick('称呼', 'Display name');
  recipient.placeholder = pick('PaaS 活动参与者', 'PaaS participant');
  theme.parentElement.firstChild.nodeValue = pick('主题', 'Theme');
  theme.options[0].textContent = pick('极简白', 'White');
  theme.options[1].textContent = pick('暖杏', 'Apricot');
  goal.parentElement.firstChild.nodeValue = pick('共同愿景', 'Shared vision');
  save.textContent = pick('保存样式', 'Save style');
  download.textContent = pick('下载 HTML 凭证', 'Download HTML');
  const canSend = document.documentElement.dataset.canSend === 'true';
  const empty = byId('empty');
  const code = empty.querySelector('code');
  const lead = canSend ? pick('在当前对话发送 ', 'Send ') :
    pick('当前对话仅供记事。请在「成员与团队」添加可对话的 AI 成员，再发送 ',
      'This chat is for notes. Add an AI member under Members before sending ');
  empty.replaceChildren(lead, code, pick('，联签后在这里预览凭证。', ' to preview a signed voucher here.'));
  drawHistory();
  say(statusMessage);
}

function drawHistory() {
  const en = document.documentElement.lang === 'en';
  const date = new Intl.DateTimeFormat(en ? 'en' : 'zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
  const value = current?.id;
  history.replaceChildren(...vouchers.map(item => new Option(
    item.number + ' · ' + date.format(item.createdAt) + ' · ' +
    (item.issued ? (en ? 'Issued' : '已签发') : (en ? 'Signing' : '联签中')), item.id)));
  if (value) history.value = value;
}

function say(text) {
  statusMessage = text;
  const messages = {
    '已保存。': 'Saved.',
    '联签中。签发后可以下载。': 'Signing in progress. Download is available after issue.',
    '保存样式后可下载更新版。': 'Save your style to download an updated voucher.',
    '凭证导出失败，请重试。': 'Export failed. Try again.',
    '已发送下载。': 'Download requested.',
    '工作台操作未完成。': 'Workbench action incomplete.',
    '操作超时，请刷新凭证后重试。': 'Request timed out. Refresh the voucher and try again.',
  };
  byId('status').textContent = document.documentElement.lang === 'en' && Object.hasOwn(messages, text) ? messages[text] : text;
}

function voucher(source) {
  const from = source.indexOf('  const date =');
  const to = source.indexOf('  let current;');
  const list = source.indexOf('      history.replaceChildren(');
  const selected = source.indexOf('      recipient.value =');
  if (from < 0 || to < from || list < to || selected < list) throw Error('Voucher frame source changed');
  return source.slice(0, from) + "  let vouchers = [], statusMessage = '';\n" +
    [voucherOptions, drawHistory, say].map(fn => fn.toString()).join('\n') +
    "\nwindow.addEventListener('clowder-frame-options', voucherOptions);\n" +
    source.slice(to, list) + '      vouchers = result.items;\n      drawHistory();\n' + source.slice(selected);
}

const edits = [];
for (const [folder, files] of [
  ['feedback', ['bridge.js', 'form.js', 'history.js', 'main.js', 'report.js']],
  ['paas-easter-egg', ['bridge.js', 'panel.js']],
]) {
  for (const file of files) {
    const path = resolve(root, folder, 'ui', file);
    if (realpathSync.native(path).toLowerCase() !== path.toLowerCase()) throw Error('Unexpected export path');
    const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    if (source.startsWith(marker)) continue;
    const next = folder === 'feedback' ? feedback(source, file) : file === 'bridge.js' ? bridge(source) : voucher(source);
    parseModule(next);
    edits.push([path, marker + next]);
  }
}
for (const [path, next] of edits) writeFileSync(path, next, 'utf8');
console.log('Localized UI files in isolated exports', edits.length);
