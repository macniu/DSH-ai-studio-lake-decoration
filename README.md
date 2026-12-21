# DSH 插件 · 输入框冰湖动画（Frozen Lake Composer）

`DSH-ai-studio-lake-decoration` — 一个 DeepSeek Harness（DSH）插件。

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的对话输入框加一层 **Google AI Studio 风格的冰湖动画与磨砂折射**：停手 3 秒，整张输入框缓缓结冰，冰面下有小人在滑冰、冰钓、打冰球、放风筝、搭雪堡；一开始打字，冰面就在 0.8 秒内解冻，恢复清爽。

> A decorative frozen-lake animation with frosted-glass refraction for the DeepSeek Harness composer: stop typing for 3 seconds and the whole input card slowly freezes over; typing thaws it away in under a second.

![demo](plugin/docs/demo.gif)

| 浅色 | 深色 |
| --- | --- |
| ![light](plugin/docs/preview-light.png) | ![dark](plugin/docs/preview-dark.png) |

## 功能

- **覆盖整张输入框**：通过 `conversation.input.overlay` 槽位把动画层铺满输入框卡片（输入区、工具栏、占位提示都含在内），尺寸跟随卡片实时变化（`ResizeObserver` + window resize），自动适配卡片圆角。
- **湖面严格裁剪在输入框内，空中元素可以探出**：冰面、冰钓、冰球、滑冰与磨砂折射都按卡片圆角裁剪；放风筝与雪迷宫场景中的风筝等空中元素会从输入框上沿探出最多约 56px（沿用 AI Studio 原版效果）。
- **完整的小场景**：滑冰、冰球、冰钓、放风筝、雪迷宫/雪堡，由内联的 FrozenLake 渲染引擎（`plugin/lake.js`）驱动，随主题切换深/浅配色。
- **磨砂折射**（移植自 AI Studio 原版覆盖层）：引擎生成的位移贴图经 SVG `feImage` + `feDisplacementMap`（R/G/B 三通道分别位移）+ `feColorMatrix` + `feBlend` 的滤镜链处理，再通过 `backdrop-filter: url(#filter) blur(...) saturate(...)` 施加到冰层上，并叠加轻微色调偏移。只支持 Chromium 桌面版的 SVG `url()` 背景滤镜，其他浏览器自动退回普通 `blur(...) saturate(...)`。
- **结冰 / 解冻节奏**：空闲 3 秒后开始渐显（3 秒冻结渐变），输入、点击、按键、粘贴、拖放、滚动等任何输入框内的操作都会触发 0.8 秒解冻；发送消息也会解冻。
- **不挡输入**：动画层 `pointer-events: none`，文字永远在冰面之上可读，发送按钮、输入法、文字选择都不受影响。
- **设置页开关**：设置 →「输入框冰湖动画」→「输入框有内容时也播放动画」（默认关闭）。打开后输入框有草稿文字时停顿 3 秒也会继续播放动画，有文字期间会关闭磨砂背景滤镜以保证文字清晰；不打开则只在输入框为空时播放。
- **尊重系统「减少动态效果」**：`prefers-reduced-motion: reduce` 下只显示静态冻结帧，不做持续运动，并关闭折射位移（保留模糊与饱和度）。
- **纯本地、零依赖**：不发起网络请求，不收集数据；引擎与逻辑全部内联进 `plugin/client.js`。

## 安装

### 方式一：DSH 插件页直接安装（推荐）

1. 打开 DSH 左侧 **插件** 页（插件管理）。
2. 点击 **添加插件**。
3. 在「包名或地址」输入框粘贴：

   ```text
   github:macniu/DSH-ai-studio-lake-decoration#path:plugin
   ```

4. 点击 **安装**，等待安装完成（首次安装时本机需要能访问 GitHub；如果走代理，请确保 git 的 `http.proxy` 已配置）。
5. **完全退出并重新启动 DSH**（新插件需要重启后才会加载）。

> 想锁定到某个版本，可在 `#` 后加上 40 位 commit：`github:macniu/DSH-ai-studio-lake-decoration#<commit>&path:plugin`。
> 也可以直接输入本地目录路径（必须是绝对路径）安装。

### 方式二：命令行 / 本地目录

```bash
git clone https://github.com/macniu/DSH-ai-studio-lake-decoration.git
# 然后把仓库里的 plugin 目录路径填进 DSH 的「添加插件」（绝对路径）
```

或在 DSH 自带 pnpm 的 profile 目录里执行：

```bash
pnpm add "github:macniu/DSH-ai-studio-lake-decoration#path:plugin"
```

## 使用

安装并重启后无需任何配置：在输入框里不输入也不操作，停顿约 3 秒，整张输入框就会缓缓结上冰面动画；开始输入、点击输入框或发送消息，冰面会在约 0.8 秒内解冻。

### 「输入框有内容时也播放」

DSH **设置 → 输入框冰湖动画 → 输入框有内容时也播放动画**（默认关闭）：

- 关闭：只有输入框为空（无草稿文字、无附件、输入状态空闲）时才会结冰。
- 打开：输入框已有文字时，停顿约 3 秒也会播放动画；播放期间磨砂折射自动关闭，只保留冰面动画，文字保持清晰。开关即时生效，无需重启。

## 兼容性

- 需要 DSH 桌面端 / 支持 `conversation.input.overlay` 与 `settings.section` 槽位的版本。
- SVG 折射滤镜只在桌面 Chromium（Chrome / Edge）上启用；Safari、Firefox 与触屏手机会退回普通模糊。
- 安装或更新插件后需要重启 DSH 才能生效。
- 结冰时输入框占位文字会被冰面遮住（这正是效果本身），一开始输入或操作就会解冻。
- 全新空会话 / hero 界面下，宿主不渲染 `conversation.input.overlay` 槽位，因此不会出现动画。

更详细的实现说明见 [docs/DETAIL.zh.md](plugin/docs/DETAIL.zh.md)（[English](plugin/docs/DETAIL.md)）。

## 从源码构建

仓库里的 `plugin/client.js` 是构建产物（`build/client.template.js` + `plugin/lake.js` 内联生成），仓库已包含可直接安装的构建产物。

```bash
node build/build-client.mjs   # 重新生成 plugin/client.js
node build/verify-client.mjs  # 无浏览器单元测试（94 项）
```

修改 `build/client.template.js` 或 `plugin/lake.js` 后记得重新运行构建与测试。

## 目录结构

```text
plugin/                  # 可直接安装的 DSH 插件包
  package.json           # bundle / client 声明
  index.js               # Host 入口：配置 schema（playWithContent）
  client.js              # 构建产物：动画层 + 折射滤镜 + 设置页
  lake.js                # FrozenLake 渲染引擎源码（构建时内联）
  cordis.patch.yml       # Bundle 补丁
  locale/                # 中英文标题与描述
  docs/                  # 详情页文档与预览图
  icon.svg               # 插件图标
build/
  client.template.js     # 客户端源码模板
  build-client.mjs       # 构建脚本
  verify-client.mjs      # 单元测试脚本
```

## 许可与第三方声明

- 本仓库中 DSH 插件胶水代码（`plugin/index.js`、`plugin/client.template.js`、构建与测试脚本、文档）以 MIT 许可发布，见 [LICENSE](LICENSE)。
- `plugin/lake.js` 以及 `plugin/client.js` 内联的 FrozenLake 渲染引擎提取自 Google AI Studio 的公开前端产物，版权归 Google 所有，**不在 MIT 许可范围内**，仅供个人学习与本地使用；如需再分发或商用请自行评估并替换为自有实现。详见 [NOTICE.md](NOTICE.md)。
