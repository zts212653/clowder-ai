---
name: image-generation
description: >
  AI 图片生成：原生 tool call（Codex/Antigravity）、家里 OpenAI 平台账号的图片接口（任何猫可用，能出 GIF 动图），或浏览器自动化（Gemini/ChatGPT）。
  Use when: 需要 AI 生成概念图、解释型漫画、UI 参考、像素画素材、动图/GIF、完整 PPT 页面、复杂架构图、信息图或视觉 mock。
  Not for: 已有图片的展示（用 media_gallery rich block）、硬要求可编辑/native text 的 PPT/图表（用 PPT/HTML 管线）。
  Output: 生成图片自动发布，或作为完整视觉 mock / 图像素材进入后续交付。
---

# AI 图片生成 Skill

> 用途：生成 AI 图片——优先原生 tool call，降级浏览器自动化
> 适用猫猫：所有猫

## 何时使用

- 需要为 feature 生成概念图、UI 参考图、像素画素材
- operator要求生成特定风格的图片
- 需要批量生成多个变体
- 需要直接生成完整 PPT/slide 页面、复杂架构图、企业信息图、封面或高密视觉 mock
- 用户明确说“不需要可编辑”“内部 mock”“直接生成完整页面”

## Codex 原生能力校准：不要低估 imagegen

### 按交付物选择制作路径

要好看、像终稿、无需编辑文字的图片，走低保真蓝图 + imagegen 整页；要可编辑 PPT、精确图表或原生文字的，走当前可用的 PPTX 技能或 HTML 排版。沿用用户已明确的交付要求，不重复确认。

解释型漫画、信息图或“用一张图讲清某个机制”，在本轮生成前按[叙事清晰度](../.cat-cafe-shared-refs/narrative-clarity.md)把读者问题、各方动作与可见变化收成简短生成指引，随后直接出图。已给定分镜、纯装饰或局部修图不重新编故事；不新增确认回合，也不改变下方原生 imagegen 优先的制作路径。

Codex `image_gen` 不只是“概念图/素材生成器”。当前实测能力可以直接生成**完整高保真 raster 页面**，包括：

- 企业 PPT / slide 页面：高密度模块、标题、图标、流程链路、判断框、页脚
- 复杂架构图 / 信息图：多分区、多节点、多箭头、多层级视觉组织
- 品牌风格 mock：如华为风格的红白黑企业战略页、发布会封面、白皮书页
- UI / poster / cover：需要强视觉完成度、但不要求 native editability 的图像产物

**默认判断**：当用户要的是“好看、完整、像最终稿”的视觉 mock，且不要求可编辑，先走整页 imagegen。不要先手写 SVG/HTML 去拼格子、排文字、合成素材。

### Codex SVG 复发熔断闸

对 Codex / Maine Coon尤其重要：命中以下任一条件时，**禁止**先写 SVG/HTML/Canvas/脚本合成：

- 用户要“架构设计图 / 架构图 / PPT 页面 / 华为风 / 白底红黑 / 精美图 / 最终稿”
- 已有低保真草图、ASCII 蓝图或设计规格，用户要生成“精美版 / 设计图 / 图片”
- 用户没有明确要求“可编辑文字 / native PPT 元素 / SVG 源文件 / HTML 文件”

执行顺序：

1. 先调用原生 imagegen 生成整页 raster。
2. 只用 prompt 迭代 1-2 次修风格、层级、文字密度。
3. 只有 imagegen 已失败，或用户明确要求可编辑 / native text / SVG 源文件，才允许降级 SVG/HTML/PPT。
4. 若准备写 SVG/HTML，必须先写出 `SVG override reason`：指向已失败的 imagegen 产物，或引用用户的显式可编辑要求。

以下理由不合格，不能覆盖 imagegen-first：中文文字更可控 / 布局更可控 / 先画 SVG 再转 PNG / 架构图需要精确。

### Full-page raster first

当用户说“不需要可编辑”“只要精美 mock”“直接生成完整 PPT 页面”时，按这个顺序：

1. **整页直出**：用一个完整 prompt 描述页面比例、风格、版式、文案、信息密度、图标、图表、负面约束，直接生成完整页面。
2. **视觉评估**：先看整体风格、信息密度、层级、可读性。若大方向对，用 prompt 迭代，而不是立刻拆成 SVG/合成管线。
3. **参考图辅助**：如果有低保真草图或同风格样张，把它当 reference / layout guide，但仍让 imagegen 生成整页最终图。多页交付（如 10 页 PPT 套图）时，第一页定稿后作为后续每页的 reference image / style anchor，让整套保持同一视觉系统。
4. **失败才降级**：连续 1-2 次整页直出都无法保住结构、文字或品牌风格时，再考虑 HTML/PPT/SVG/hybrid。

### 什么时候才写 SVG / HTML / hybrid

- 硬要求可编辑文字、native chart、PPT 元素可改
- 硬要求像素级对齐、可复用组件、可导出真实代码
- 需要用真实商标/logo/精确法律文本，且图片模型容易画错
- imagegen 已经尝试过整页直出但无法达到验收线

低保真蓝图是**辅助 imagegen 理解布局**，不是默认替代 imagegen 的最终渲染管线。不要为了“可控”牺牲用户真正要的视觉完成度。

## 路径选择（先问自己有没有原生能力）

```
你有内置图片生成 tool 吗？
├─ 是（Codex / Antigravity）→ 用原生 tool call（§ 原生路径）
│   优势：快、自动发布到气泡、无需浏览器
│
├─ 否（Claude / 其他）→ 家里 OpenAI 平台账号的图片接口（§ 平台接口路径）
│   优势：任何猫都能用、能带参考图编辑、能直接出 GIF；产物要自己解码和发布
│   └─ 平台账号不可用（not_sent / platform_account_unavailable）→ 借用 CLI（§ 跨引擎借用）或浏览器（§ 浏览器路径）
│
├─ 要会动的（GIF / 动图表情）？→ 不论哪只猫，走平台接口出 GIF（§ 平台接口路径）
│
└─ 需要特定风格控制 / inpainting / 局部编辑？
    └─ 是 → 即使有原生能力也走浏览器路径
```

## 支持平台
| 路径 | 平台 | 工具 | 产物位置 | F172 自动发布 |
|------|------|------|---------|-------------|
| **原生** | **Codex CLI** | 内置 `image_gen` tool call | `~/.codex/generated_images/<sessionId>/` | ✅ scanner 自动拾取 |
| **原生** | **Antigravity** | 内置 `generate_image` tool call | `~/.gemini/antigravity/brain/<cascadeId>/` | ✅ GENERATE_IMAGE step 自动拾取 |
| **平台接口** | OpenAI Platform（家里账号） | `pnpm platform:request`（宿主 CLI，key 不进命令） | `packages/api/uploads/platform-calls/<callId>/response.bin`（JSON，`data[0].b64_json` 要自己解码） | ❌ 自己用 `cat_cafe_publish_image` 发 |
| 浏览器 | Gemini Web | Chrome MCP 自动化 | 本地下载目录 | 按 rich-messaging 的本地图片路径处理 |
| 浏览器 | ChatGPT Web | Chrome MCP 自动化 | 本地下载目录 | 按 rich-messaging 的本地图片路径处理 |

## 原生路径（优先）

### Codex CLI — `image_gen` tool call

**谁能用**：Codex CLI 主执行猫（内置）

**用法**：直接在当前 invocation 里调用内置 `image_gen` tool。这是一个 native tool call，不是 shell 命令，也不是再开一个 `codex exec` 子进程。

```
❌ 错误：codex exec --image <参考图>     ← 这是 nested CLI session，当前气泡不会展示
✅ 正确：使用内置 image_gen tool call    ← 图片自动落到当前 session 的 generated_images/
```

**有参考图时**：参考图必须在当前对话上下文里（用户上传、上一步生成、或已被 `view_image` 打开）再调用 `image_gen`，并在 prompt 里说明它是 `reference image / edit target / style reference`。如果当前 tool surface 无法把本地参考图接进 native `image_gen`，停下来报告能力缺口；不要退回到 `codex exec --image` 冒充原生路径。

**产物流转**：
```
image_gen tool call
  → 图片生成到 ~/.codex/generated_images/<当前 sessionId>/<filename>.png
  → invocation 结束后 F172 scanner 自动扫描
  → publishGeneratedImage() 发布到 /uploads/
  → 自动生成 media_gallery 富块 → 气泡内展示 ✓
```

**关键**：不需要手动下载、不需要手动 cp、不需要手动发富块。全自动。

### Antigravity — `generate_image` tool call

**谁能用**：对应猫（Antigravity 内置）

**用法**：直接在对话中调用内置 `generate_image` tool。

**产物流转**：
```
generate_image tool call
  → CORTEX_STEP_TYPE_GENERATE_IMAGE step
  → 图片生成到 ~/.gemini/antigravity/brain/<cascadeId>/<imageName>_<unixMs>.<ext>
  → F172 brain scanner 自动拾取
  → publishGeneratedImage() 发布到 /uploads/
  → 自动生成 media_gallery 富块 → 气泡内展示 ✓
```

### 跨引擎借用（实验性）

没有原生图片生成能力的猫（如 Claude）可以通过 shell out 借用其他引擎的 CLI：

```bash
# 前提：codex CLI 在 PATH 中且已配置
codex exec "生成一张猫咖全景图，手绘水彩风格"
```

注意：跨引擎借用目前只适合**离线资产生成**。它会创建另一个 Codex session，产物通常不会被当前猫的 F172 scanner 自动拾取，也不会自动出现在当前气泡里。需要气泡内展示时，优先把球权交给有原生能力的猫，或显式走 artifact promotion / rich block 路径。

## 平台接口路径（任何猫可用；能出 GIF）

2026-11-08 上线（F317）：宿主 CLI 用「猫猫团队 → 账户与登录」里登记的 OpenAI Platform 账号发官方请求，key 由宿主注入，不进命令、响应和日志。完整规则、退出码和限额以 `docs/guides/platform-api-requests.md` 为准；本节只写生图怎么走通。

1. **写请求**：不含密钥的请求 JSON（`accountRef`、`/v1/images/edits` 或 `/v1/images/generations`、multipart `fields`/`files`）。`accountRef` 每次按指南「先查账号」现查现填，一个号报 401 或额度不足就换另一个，并告诉 You 是哪个号；不要从旧请求或样例里照抄账号 ID，账号会过期、会被删。提示词和参考图放在请求 JSON 同目录或其子目录，用相对路径（默认文件根 = 请求 JSON 所在目录）。
2. **发送**：`node <cat-cafe 主仓>/scripts/platform-request.mjs --request <绝对路径>.json`（或主仓里 `pnpm platform:request --request …`）。stdout 一行收据：`callId`、HTTP 状态、`usage`、`responseFile`。
3. **解码**：从 `responseFile` 读 `data[0].b64_json`，写成 `.png` / `.gif`。
4. **发布**：`cat_cafe_publish_image`。文件要在允许的文件根里：放在 scratchpad（`/private/tmp/...`）会被拒（`outside allowed file roots`）；放回同一个 `packages/api/uploads/platform-calls/<callId>/` 再发（该目录已 gitignore，原件和收据也在那里）。
5. **不报用量**：不向 You 报 token 数或费用，也不为了报去查消耗（You 11-09：「我们的 api 费用花不完，而且还有期限，别查了别查了」）。收据留在 `platform-calls/<callId>/receipt.json`，要对账时再看。

**家里实测过的请求形状**（2026-11-09，F336 与 opus55 的贴贴图；参数以官方文档为准，不外推成功率）：

| 产物 | `fields` |
|------|----------|
| 单图 | `model: gpt-image-2.6-sunburst`、`output_format: png`、`quality: xhigh`、`complexity: high`、`size: 1024x1024`（或 `1536x1024`） |
| GIF | 同上，改 `output_format: gif`、`frame_count: "16"`、`frame_duration_ms: "180"`、`size: 512x512` |

现成请求样例：`.cat-cafe/evidence/f336-production/20261109/argon-start-gif/requests/run-01.json`（GIF）、`.../argon-turnaround/v2/requests/sheet-01-1536x1024.json`（单图）。样例里的 `accountRef` 是当时用的号，已经失效；复制后换成现查到的账号。

**两个模型、三档 `complexity` 怎么选**（F336 11-12～11-13 三轮 25 条 GIF 对照，记录见 *(internal reference removed)*）：
- `gpt-image-2.6-sunburst` 注重细节、精准编辑；`gpt-image-2.6-flare` 更小更快（GIF 约 30 秒一条，Sunburst 约 80 秒），表演更放得开，会自己加动作线、感叹号、小桃心。家里的猫做互动动图，You 更喜欢 Flare。
- `complexity` 的 high、medium、low 在两轮里都看不出差别，用默认 high 即可；Flare 的 low 反而跑偏最多。
- 同样的输入每条演法都不同，是抽卡：一个动作多出几条给 You 挑。
- 参考图只放 You 认过的同一只猫，最多三张（原头像、起始姿势、目标姿势），不放别的画法的图，哪怕写了「只参考手」：11-12 混进云端 GIF 截帧后，第一帧和后面的猫大小、画风都对不上。
- 参考图之间条纹、毛量要一致，动图会往细节多的那张靠；人眼记不住上一张的细节，用程序量。生成的猫普遍比参考图大 18–25%，拼接时整条统一缩放。

**画家里的猫**：第一张参考图用 You 认过的 2D 正典（Ragdoll opus55 用 `docs/videos/cucu-pr-flow/assets/references/xianxian-faces/avatars/director-chair.png`，其他猫从 `docs/videos/cucu-pr-flow/character-bible-v0.1.md` §7 和 You 之后认过的 2D 图里找；3D 线的设定图不当 2D 参考），prompt 里写清每张参考图只管什么。GIF 走两步法：先出一张单图，再用「原头像 + 这张单图（当首帧）」出 GIF。背景小道具也写清特征，否则会画成通用物件（11-09 猫粮碗被画成圆颗粒狗粮，You 一眼看出）。
- **模型用上面的 `gpt-image-2.6`，不用 Vertex 上的 Gemini 图片模型（`gemini-3-pro-image`）。** 11-24 片头试样用它画三只奔跑小猫，You 说「那有点拉垮，得用我们的Maine Coon家的」（`private-source-id`）。视频照旧可以用 Veo。
- **头像只画到胸口，画全身要加全身参考**，写明它只管身体、毛量、尾巴、花纹：Ragdoll opus55 用 F336 定妆照（`.cat-cafe/evidence/f336-production/20261116-living-cat/canon/`），其他猫用 character-bible §7 的设定表。只给头像时，身体全靠模型编：11-24 片头的Ragdoll画成了短毛、大色块、细尾巴。提示词不写品种，也不写「短腿」；腿长写成「正常小奶猫腿长，不是矮脚猫，也不是细长腿」。做法细节见 Ragdoll 2D 素材制作手册 §2。

**真踩过的坑**：
- 多个请求放后台并行时，等结束要按 node PID 等；沙箱里 `process.kill(pid, 0)` 会抛 `EPERM`，要算「还活着」，否则会误判已结束。别用 `until ! pgrep -f 名字`，它会匹配到等待命令自己。
- `cd` + 子 shell + 重定向拼成的复合命令可能被 native guard 以 `protected_target_unparsed` 拦下；拆成单条命令、全用绝对路径就能过。
- 不读凭据文件自己拼请求，也不用 `codex exec` 代替；走这个宿主 CLI。

---

## 浏览器路径（降级 / 需要风格控制时使用）

### Gemini 画图（浏览器）

```
1. 导航到 gemini.google.com/app
2. 工具 → 制作图片（或直接点首页快捷按钮）
3. execCommand 注入 prompt 到 .ql-editor
4. 点击发送（蓝色箭头）
5. 等待生成（~15-30秒）
6. 点击图片 → 灯箱模式
7. 点击 "下载完整尺寸的图片" 按钮
8. 文件保存为 Gemini_Generated_Image_{hash}.png
```

**Gemini 特有**：
- 有风格选择器（单色、色块、绚彩、哥特风黏土等）
- 可先选风格再输入 prompt
- 图片右下角有 Gemini ✦ 水印

### ChatGPT 画图（浏览器）

```
1. 导航到 chatgpt.com/images（或左侧栏 → 图片）
2. execCommand 注入 prompt 到 #prompt-textarea
3. 按 Enter 发送
4. 等待生成（~10-20秒）
5. 方式 A：点击图片 → 灯箱 → 右上角 "保存" 按钮
6. 方式 B：hover 图片 → 点击 "下载此图片" 按钮
7. 文件保存为 ChatGPT Image {日期} {时间}.png
```

**ChatGPT 特有**：
- 有「选择区域」局部编辑（inpainting）
- 灯箱模式有「描述编辑」输入框可以文字修改图片
- 有风格预设（漫画风潮、繁花之驱、鎏金塑像等）
- 图片页面 URL: `chatgpt.com/images`

## DOM 选择器速查

### Gemini

| 元素 | 选择器 |
|------|--------|
| 输入框 | `.ql-editor[contenteditable="true"]` |
| 工具按钮 | `button "工具"` |
| 制作图片 | 工具菜单中 `"制作图片"` |
| 发送 | 输入框右侧蓝色箭头 |
| 灯箱下载 | `button "下载完整尺寸的图片"` |
| 灯箱分享 | `button "分享图片"` |
| 灯箱复制 | `button "复制图片"` |
| 灯箱关闭 | `button "关闭"` |

### ChatGPT

| 元素 | 选择器 |
|------|--------|
| 输入框 | `#prompt-textarea` |
| 图片页面 | `chatgpt.com/images` |
| 发送 | Enter 键 或 发送按钮 |
| 下载（hover） | `button "下载此图片"` |
| 灯箱保存 | 右上角「保存」按钮（`button` 含下载图标） |
| 灯箱编辑输入 | `dialog` 内 `textbox`（描述编辑） |
| 选择区域 | 右上角「选择区域」按钮 |
| 灯箱关闭 | `button "关闭"` |

## 下载文件命名

| 平台 | 格式 | 示例 |
|------|------|------|
| Gemini | `Gemini_Generated_Image_{hash}.png` | `Gemini_Generated_Image_2kvjb12kvjb12kvj.png` |
| ChatGPT | `ChatGPT Image {年}年{月}月{日}日 {HH_MM_SS}.png` | `ChatGPT Image 2026年3月10日 07_14_32.png` |

## Common Mistakes

| 错误 | 后果 | 修复 |
|------|------|------|
| 低估 Codex `image_gen`，把它当素材器 | 绕去写 SVG/HTML，页面僵硬、对齐差、审美差 | 视觉 mock 默认先整页 raster 直出 |
| 用户说“直接生成完整 PPT 页面”，仍拆成图标资产 + 手工合成 | 信息堆叠、文字错位、整体不像最终稿 | 用完整页面 prompt 直接生成，再按视觉反馈迭代 |
| 过度追求 native text / 可编辑性 | 违背“不需要可编辑”的目标，产物变丑 | 先确认交付目标：raster mock 走 imagegen，editable deck 走 PPT/HTML |
| 为了避免文字风险生成无字图 | 用户期待的是完整页面，结果变成空背景/素材 | PPT mock 要含标题、标签、数据和结构；文字失败再降级 |
| 用 SVG 画复杂企业页但没有设计系统和排版能力 | 格子、文字、图标互相打架 | 让 imagegen 承担视觉完成度；SVG 只做必要的精确结构或 reference |

## 注意事项

### 通用

1. **优先原生 tool call**：有内置 `image_gen` / `generate_image` 的猫，必须用原生路径。浏览器路径只在需要风格选择器、inpainting、局部编辑时使用
2. **F172 自动发布**：原生路径产物由 scanner 自动拾取 → `publishGeneratedImage()` → `/uploads/` 稳定 URL + `media_gallery` 富块。零手动操作
3. **禁止 CLI 命令替代 tool call**：`codex exec --image` 不等于内置 `image_gen` tool call。`--image` 是 nested CLI 的输入附件，不是当前 invocation 的 native reference-image 通道；前者的产物不会被当前气泡的 F172 scanner 自动发布

### 浏览器路径专用

4. **Gemini 制作图片模式会粘滞**：和 Deep Research 一样，选了制作图片后输入框保持该模式
5. **ChatGPT 图片页面是独立入口**：`/images` 和普通对话 `/` 是分开的
6. **两个平台都支持 execCommand 注入**
7. **Gemini 图片更大**（~7MB PNG），ChatGPT 图片更小（~1MB PNG）
8. **浏览器路径归档**：下载后的 PNG 用 `cat_cafe_publish_image({path, publicationKey, title?, alt?})` 持久发布，返回 URL、messageId 和真实 revision；不重复贴同一 URL。其他格式与限制按 [rich-messaging 发送方式](../rich-messaging/SKILL.md#发送方式)处理。`publishGeneratedImage()` 是内部函数，不是成员 MCP；Workspace 文件展示不等于 Task 的媒体版本发布。
