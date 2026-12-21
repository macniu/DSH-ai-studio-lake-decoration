# DSH 插件 · 输入框冰湖动画

`DSH-ai-studio-lake-decoration`（插件包名 `@local/ai-studio-lake-decoration`）让 DSH 的对话输入框在空闲时“结冰”：当你在输入框前停顿约 3 秒，整张输入框卡片会被一层冰湖动画缓缓覆盖，卡片像结上薄冰一样透出冰面与小人；一旦开始输入或操作输入框，冰面会在约 0.8 秒内解冻隐去，输入区域恢复清爽。

## 功能特性

- 通过 `conversation.input.overlay` 槽位，把动画覆盖在整张输入框卡片上（铺满输入区、工具栏与占位提示）：湖面、冰钓、冰球、滑冰与磨砂折射都严格按卡片圆角裁剪在输入框内；放风筝、雪迷宫等场景里的空中元素（风筝、飞鸟等）会从输入框上沿探出最多约 56px，这是沿用 AI Studio 原版的效果。
- 覆盖面积实时跟随输入框尺寸：监听卡片 `ResizeObserver` 与窗口 resize，输入框变宽变高时动画画布同步缩放，始终完整覆盖整张卡片。
- 由随包分发的 FrozenLake 渲染引擎绘制（引擎源码见 `lake.js`，由 `build/build-client.mjs` 构建时内联进 `client.js` 执行），包含滑冰、冰球、冰钓、放风筝、雪堡/雪迷宫搭建等小场景。
- 结冰过程是渐进的：约 3 秒冻结时长里，冰面与磨砂效果一起由透明渐到清晰，随后持续播放。
- 磨砂折射效果（移植自 Google AI Studio 原版覆盖层）：引擎生成的 SVG 位移贴图经过位移 + 颜色矩阵 + 滤色混合的滤镜链，再通过 CSS `backdrop-filter: url(#filter) blur(...) saturate(...)` 施加在冰层上，并叠加随主题微调的色调。该效果只在动画显示时生效，开始输入立即撤掉。不支持 SVG `url()` 背景滤镜的浏览器（例如非 Chromium 内核）自动退回为普通的 `blur(...) saturate(...)`。
- 默认只在输入框为空（草稿文字为空、没有附件、且输入状态为空闲）时结冰：输入框里有文字时，即使停下 3 秒也不会出现，避免影响阅读。
- 配置项 `playWithContent`（“Play the frozen-lake animation even when the composer already contains text; it resumes after every pause.”）：在 DSH 设置里提供（打开设置 → 左侧「输入框冰湖动画」→ 打开开关「输入框有内容时也播放动画」），默认关闭。开启后，输入框已有草稿文字（且无附件、输入状态空闲）时，停顿 3 秒也会播放动画，并在每次停顿后重新播放；有文字期间磨砂背景滤镜会关闭以保证文字清晰，动画仍继续播放。
- 大约 3 秒没有输入或操作输入框后开始结冰；开始输入、点击输入框、按键、粘贴、拖放或组词时，冰面在约 0.8 秒内解冻隐去，并重新开始空闲计时。发送消息时也会解冻。
- 文字输入始终位于最上层并保持可读；动画层不拦截鼠标事件（`pointer-events: none`），发送按钮等卡片内控件仍可见可点，不影响输入法、文字选中和点击操作。
- 暗色/亮色配色跟随 DSH 主题（`body[data-ds-dark-theme]`），暗色与亮色的磨砂色调略有差异。
- 支持系统“减少动态效果”（`prefers-reduced-motion: reduce`）：以静态冻结帧呈现，不做持续运动，并关闭折射位移；磨砂背景的模糊与饱和度仍然生效。
- 纯装饰：不发起任何网络请求，不收集任何数据。

## 安装

在 DSH 左侧「插件」页点击「添加插件」，在「包名或地址」中填入下面的地址并安装，然后完全退出并重启 DSH：

```text
github:macniu/DSH-ai-studio-lake-decoration#path:plugin
```

也可以直接选择本目录（绝对路径）在插件页安装。

源码、预览图与完整安装教程见仓库主页：<https://github.com/macniu/DSH-ai-studio-lake-decoration>。

## 使用说明

默认无需配置：在输入框中停顿约 3 秒（不输入也不操作输入框），整张输入框会缓缓结上冰面动画；开始输入、点击输入框或发送消息，冰面会在约 0.8 秒内解冻，之后重新进入空闲计时。如需在输入框已有草稿文字时也播放动画：打开 DSH 设置 → 左侧「输入框冰湖动画」→ 打开「输入框有内容时也播放动画」，无需重启即时生效。

## 已知限制

- 仅在宿主渲染 `conversation.input.overlay` 槽位的地方显示（常规输入框会话）；全新空会话 / hero 空白界面下可能不会出现。
- 安装或更新本插件后需要重启 DSH 才能生效（`application: restart-required`）。
- 结冰显示时卡片会被冰面覆盖（这正是设计效果），框内占位提示也会被一并遮住；一旦开始输入就会解冻，所以不会影响正常输入。开启 `playWithContent` 后输入框有文字时磨砂背景滤镜会关闭，避免影响文字可读性。
- SVG `url()` 折射背景滤镜依赖 Chromium 桌面浏览器，其他浏览器会自动退回为普通模糊。
- 效果已通过单元测试与无头浏览器模拟验证，尚未在真实登录的 DSH 页面上验证。
- 动画由内联在 `client.js` 中的 FrozenLake 渲染引擎绘制（源码保存在 `lake.js`），不依赖外部资源。

## 目录与文件

- `package.json` — 包声明与 DSH bundle / 客户端导出配置。
- `index.js` — Host 入口，定义插件配置项（`playWithContent`）。
- `client.js` — 浏览器端渲染逻辑，注册覆盖输入框的动画层、磨砂折射滤镜、解冻逻辑，以及设置里的「输入框冰湖动画」开关。
- `lake.js` — FrozenLake 渲染引擎源码（构建时由 `build/build-client.mjs` 内联进 `client.js`）。
- `cordis.patch.yml` — Bundle 补丁。
- `locale/en.json`、`locale/zh.json` — 英文与中文的标题、描述及详情文档指向。
- `docs/DETAIL.md`、`docs/DETAIL.zh.md` — 英文 / 中文插件详情页文档。
- `docs/demo.gif`、`docs/preview-light.png`、`docs/preview-dark.png` — 效果预览图。

## 许可

插件胶水代码以 MIT 许可发布（见仓库根目录 `LICENSE`）。`lake.js` 及内联在 `client.js` 中的 FrozenLake 渲染引擎提取自 Google AI Studio 公开前端产物，版权归 Google 所有，不在 MIT 许可范围内（见仓库根目录 `NOTICE.md`）。
