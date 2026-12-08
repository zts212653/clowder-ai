# 石墨主题

`graphite` 是叠在系统默认主题上的增量包：页面、组件、文案都沿用 `default`，这个包只写和它不一样的地方。选中它时 Host 先加载 `default`，再加载这个包。

## 它想做成什么样

一个 agent 工作台：左边一条侧栏，中间是对话，右边是按需打开的工作台。

- **布局自己说话。** 不写问候语、引导语和重复的说明；一页空白加一个输入框，本身就说明了这里做什么。
- **次要的东西悬停才出。** 知道在哪儿的人才会用的操作（筛选、更多操作、拖动手柄、说明用的问号、消息的时间和轨迹）平时不占画面。主操作和状态不藏。
- **强调色就是墨色。** 选中、按下、主按钮都是黑白灰；彩色只留给状态（在跑、等你决定、出错、完成）。
- **没有壁纸和毛玻璃。** 四层纸：侧栏最沉，主区亮一点，卡片和输入框最亮。
- **猫用照片头像**，名字不上色。
- **额度叫「猫粮」。**

## 和默认主题不一样的地方

| 地方 | 默认主题 | 石墨 |
| --- | --- | --- |
| 外壳 | 窄栏 + 侧栏 + 主区 | 只有侧栏；窄栏上的待办、设置并进侧栏，作品入口常显 |
| 收起侧栏、窄屏 | 窄栏留着，靠它上面的入口换页 | 只剩主区；每个页头最前面有把侧栏叫回来的按钮 |
| 设置的入口 | 十一项平铺，行上可固定到窄栏 | 分成团队 / 协作 / 系统三组，第一行回到对话 |
| 对话行 | 两行，带参与者和状态短语 | 一行标题；在跑的前面转一圈，等你决定的前面一个点 |
| 消息 | 带竖条的气泡、句柄、时间 | 小头像加名字，正文不描边；时间、召回、轨迹悬停才出 |
| 新对话页 | 问候语 + 输入框 | 只有输入框，下面两个入口是灰字 |
| 空的对话 | 欢迎语 + 三张提示卡 | 只有输入框 |
| 设置页 | 每行一个问号，只读行带「只读 / 需重启」 | 这些指到那一行才出 |
| 主题页 | 可选三栏 / 两栏、背景图 | 这两项不出现（石墨下没有意义） |
| 选中的筛选项、菜单项 | 蓝色 | 墨色 |
| 头像 | 卡通头像 | 八个品种各一张照片；自己上传的头像不动 |
| 字体 | Inter + 思源黑体 | Geist + 系统中文字体 |
| 额度 | 「额度」 | 「猫粮」（只改中文） |

## 增量是怎么叠上去的

主题包按 id 整条替换声明，所以不同的改动走不同的路，能用轻的就不用重的：

1. **色板**（`theme.yaml` 的 `pdl.tokens`）：把石墨的颜色填进默认主题自己的变量名。默认主题的样式直接生效，绝大多数页面只靠这一层就成立。
2. **样式**（`components/graphite/*.css`）：挂在默认主题的类名上。`.app` 上有 `g-shell` 这个类，规则都以它开头；画在 `.app` 外面的浮层（待办、菜单）用 `:root[data-look="graphite"]`。
3. **文案**（`i18n/<语言>/graphite.json`）：同名的键盖过默认主题的。顶层键是命名空间（`chat`、`workbench`……），不是默认主题的文件名。
4. **结构**（`theme.yaml` 里 `# >>> derived` 到 `# <<< derived` 之间）：布局树、插槽、视图只能整条替换，这一段由脚本从默认主题的声明推出来，**不要手改**。工作台面板的标题和说明是装载默认主题时就取成字符串的，文案覆盖盖不到（[#2334](https://github.com/zts212653/clowder-ai/issues/2334)），要改得在这一段把那一条面板再声明一遍。
5. **脚本**（`components/graphite/*.js`）：只有上面四种都够不着时才用。

## 文件

| 文件 | 管什么 |
| --- | --- |
| `graphite/theme.yaml` | 身份、素材、推导出来的结构、色板 |
| `graphite/components/graphite/g1-base.js` | 给 `.app` 加 `g-shell`，字体和圆角档位，正文字号默认 14 |
| `graphite/components/graphite/g1-portrait.js` | 自带的卡通头像按品种换成照片 |
| `graphite/components/graphite/g1-catfood.js` | 默认主题脚本里拼出来的「额度」换成「猫粮」 |
| `graphite/components/graphite/g1-navback.js` | 每个页头都带上「打开列表 / 展开侧栏」（没有窄栏之后把侧栏叫回来的入口） |
| `graphite/components/graphite/g2-shell.css` | 侧栏、对话行、主区顶栏 |
| `graphite/components/graphite/g3-chat.css` | 消息、输入框 |
| `graphite/components/graphite/g4-pages.css` | 新对话页、列表、设置页、工作台面板 |
| `graphite/components/graphite/g9-reveal.css` | 所有「常态隐藏、悬停才出」的规则 |
| `graphite/i18n/` | 改过的文案 |
| `graphite/assets/`、`graphite/licenses/` | Geist 字体（OFL-1.1）和八张头像 |
| `../../../test/browser/theme-preview/derive-graphite.mjs` | 推导脚本 |
| `../../../test/browser/theme-preview/serve.mjs` | 带演示数据的预览 |

## 改它的规矩

- **悬停显现只写在 `g9-reveal.css`。** 整份规则包在 `@media (hover: hover)` 里，触屏上照常显示；用透明度藏（位置留着，出现时版面不跳）；键盘走到它、或它处在按下 / 展开状态时一直显示。每加一处，先写藏，再写什么时候出。
- **不重写默认主题已有的样式**，只写差别。能改变量就不写规则。
- **`--yn-blue` 跟着墨色走**（它在默认主题里标的是选中、按下、勾选）。默认主题拿它画状态或数据的地方，在那一处把变量改回该有的颜色，不去压那条规则：在跑的消息前面的点用 `--info`（`g3-chat.css`），Token 趋势图的柱子用 `--g-chart-blue`（`g4-pages.css`）。以后看到石墨里哪块本该有颜色的东西成了黑白，先查它是不是用了这个变量。
- **结构的改动写进推导脚本**，不直接写进 `theme.yaml`。脚本里每一处都点名默认主题的某个入口或某句话，默认主题不再有它时脚本报错，不会悄悄漏掉。
- **引用不到默认主题的片段**（`$frag`，见 [#2331](https://github.com/zts212653/clowder-ai/issues/2331)）：抄过来的声明由脚本就地展开。
- **没有窄栏是石墨自己的事。** 默认主题有几处规则写死了最左边有一条窄栏（收起侧栏后的列、窄屏抽屉的起点、手机宽度的列、工作台的宽度），都在 `g2-shell.css` 开头改掉了。动外壳之后，在桌面收起侧栏、820 宽、390 宽三种状态下各看一遍对话、作品和一页设置：主区要占满，页头要有把侧栏叫回来的按钮。
- `theme.yaml` 里带 ` #` 的值要加引号（阴影里的十六进制颜色），否则后半截会被当成注释。
- 文件里不用表情符号（仓库的检查会拦）。

## 默认主题更新之后

```bash
cd packages/web
node test/browser/theme-preview/derive-graphite.mjs --check   # 结构有没有落后
node test/browser/theme-preview/derive-graphite.mjs           # 落后就重推
```

脚本管不到的三样要自己过一遍：

- 样式依赖的类名。主要是 `.nav` `.nav-head` `.nav-item` `.cafe-navbar` `.cafe-ghead` `.cafe-trow` `.chat-head` `.msg` `.msg-head` `.msg-meta` `.cat-bubble` `.composer` `.target` `.page-head` `.section-head` `.row` `.row-trail` `.status` `.help-q` `.lr` `.lr-lead` `.lr-grip` `.vw-hero` `.cafe-greet` `.tpl-grid` `.lr-pre` `.lr-sub` `.msg-meta-start` `.vw-meta` `.group.bars` `.theme-dot` `.inbox`，以及 `#st-layout`、`[data-change="bgPick"]`、`[data-act="rail"]`、`[data-view="cafe.home"]`、`[data-view="chat.welcome"]`、`[data-view="works.recent"]`。
- 文案的键（`i18n/zh/graphite.json` 里那些）。
- `g1-catfood.js` 接的两个视图模型：`VM.ynOpsQuota`、`VM.ynTeamLedger`。
- `g1-navback.js` 接的页头函数 `pageHead`，用到 `btn`、`CS.navHidden`，以及按钮的两个类名 `.nav-toggle`、`.cafe-expand` 和状态类 `.cafe-hidden`、`.nav-open`。

## 预览

```bash
pnpm --dir packages/agent-contract build        # 只需一次
cd packages/web
node test/browser/theme-preview/serve.mjs --theme graphite --web 5183 --api 3183
```

真实的网页加主题文件，后面是一份演示数据：没有 Redis、没有猫在跑。改主题文件或演示数据后刷新页面即可。演示接口没接住的请求会记到启动时打印的日志里；目前召回、日程、项目资料、视频项目、功能看板这几块没有演示数据，面板显示的是读取失败或空状态。

演示数据照不到的地方（日程、功能看板、信号、运维、空的对话、没有参与者的对话行）要在带真实数据的开发实例上看：按 worktree 的规矩给这个工位配自己的端口偏移，用 `pnpm dev:direct` 起，在主题页选石墨。演示预览和开发实例同时开时，给预览指定单独的构建目录（`CAT_CAFE_WEB_TEST_DIST_DIR=.next-test-graphite` 加对应的 `CAT_CAFE_WEB_TEST_TSCONFIG`），两边不抢 `.next`。

## 还没做的

- **主题列表里石墨的色点**：包没有地方声明自己的色点，列表给的是默认配色的强调色。用着石墨时样式把它改成墨色；用着别的主题时，列表里石墨那一行仍是默认配色的颜色。
- **默认配色里已有一个也叫 `graphite` 的**（蓝色强调），和这个包同名不同物。
- **消息下面的「工具调用 成功 N · 失败 N · 子代理 N」**保留默认主题的说法：它由三句拼成，没法只在有失败时才显示失败数；要改得整条替换四种消息的声明。
- **账号服务商回传的原话**（「5小时使用限额」）不改。
- **手机宽度下在抽屉里选了对话，抽屉不会自己收起**，要再点一次按钮：默认主题也是这样，没有动。
- 石墨在旧底包上单独设计过的版式没有搬过来：功能看板与依赖全景、信号的批量处理、运维治理、命令面板、侧栏底部的猫、待办和作品的整页。这几处现在是默认主题的版式换了色板。
