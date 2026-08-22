# 洁宝（Jiebao）—— 围棋 AI WebUI

<p align="center">
  <img src="docs/screenshots/review.png" alt="复盘界面：胜率曲线、逐手数据与变着探索" width="800">
</p>

混合架构围棋对弈与复盘应用，运行在本机（macOS / Apple Silicon）：

- **KataGo 本地引擎**（官方 Metal 后端）负责选点、形势判断、点目与复盘分析——棋力远超职业九段，每步响应 <0.1s
- **DeepSeek V4 Flash** 负责「洁宝」人格讲解——仅在终局后（由你手动触发终局），做全盘复盘解说与逐手点评；对局与点目期间绝不调用大模型

## 功能

- 自定义开局：棋盘 9/13/19 路、贴目、中国/日本规则、让子、自由摆子、执黑/执白
- 难度四档：
  - **入门**：乱战人格——每局开局随机棋风（稳健/均衡/狂野），像人类一样偶尔下出恶手，恶手频率天然随机
  - **业余 / 职业 / 最强**：始终下最强手
- 先手规则（围棋惯例）：无摆子黑先（执白时洁宝先落第一子）；摆子局对手先行
- 实时对弈：禁入点/打劫校验（客户端 + KataGo 双保险），双方虚手不自动终局，可悔棋
- 终局点目：手动触发，死子标记，中国数子法 / 日本数目法切换，引擎自评与自算差异警示
- 两档复盘：
  - **快速复盘**：约 100 visits × 8 批并发，19 路长谱目标 1 分钟内（默认档位）
  - **完整分析**：250 visits × 4 批，带进度条，约 2–3 分钟
  - 胜率曲线、逐手数据卡、变化图探索（虚子预览候选走法）
- 洁宝讲解：全盘复盘讲解（总评 + 关键处 + 逐手点评，结构化呈现）+ 讲解本手（流式打字机输出）
- 复盘/点目面板可「新对局」一键返回开局设置（放弃当前对局，含确认）
- 断线重连：WS 指数退避重连，复盘/点目/讲解快照自动补发

## 环境要求

- macOS（Apple Silicon，KataGo 官方 Metal 后端需要 GPU）
- [Homebrew](https://brew.sh)（用于安装 KataGo）
- Windows 10/11 x64（实验性支持，见下文 Windows 安装）
- Node.js ≥ 20（本地在 v24 上开发验证）

## 快速开始（macOS）

```bash
# 1. 安装 KataGo（Apple Silicon 预编译，含 Metal 后端）
brew install katago

# 2. 下载官方权重（KataGo 官方训练站，写入 data/models/）
./scripts/download-model.sh

# 3. 依赖与启动（开发模式）
npm install
npm run dev        # 打开 http://localhost:5173（vite 代理到 :3001）

# 生产模式：构建后由 Node 服务直接托管前端
npm run build
npm run start -w @jiebao/server   # 打开 http://127.0.0.1:3001

# 一键启动（依赖检查 → 构建 → 服务 → 自动打开浏览器）
./scripts/start-app.sh

# 引擎性能自检（可选）
./scripts/benchmark.sh
```

首次运行会把 `scripts/analysis.cfg.example` 复制为 `data/analysis.cfg`（可按机器调整 `numAnalysisThreads`）。

## Windows 安装

下载 release 中的 `jiebao-v0.1.0-windows.zip`（含源码 + 依赖 + 构建产物，Windows 专用），解压后：

```bat
:: 1. 一键安装：检查 Node → 下载 KataGo 官方 OpenCL 构建 → 模型权重 → npm 依赖
setup-windows.bat

:: 2. 一键启动（构建 → 服务 → 自动打开浏览器）
start-app.bat
```

- KataGo 采用官方 v1.16.0 OpenCL Windows 构建（最后提供 OpenCL 的版本，兼容 NVIDIA/AMD/Intel 显卡；v1.17 起 Windows 仅有 TensorRT/CUDA 构建）
- OpenCL 需要显卡驱动；无独立显卡会退回 CPU 计算（较慢）
- 引擎安装位置 `engine/katago.exe`（可用 `KATAGO_BIN` 环境变量指向其他路径，或替换成 TensorRT 构建）
- Windows 支持为实验性：代码由 GitHub Actions 的 windows-latest 运行器持续验证（全量单测/类型检查/构建），引擎对弈表现未在实体 Windows GPU 上基准测试

## 安装为独立应用（PWA）

洁宝是一个可安装的 PWA——用 `start-app.sh`（macOS）或 `start-app.bat`（Windows）启动后，可以把 http://127.0.0.1:3001 安装成独立窗口应用（无浏览器地址栏）：

- **Chrome / Edge**：地址栏右侧「安装」按钮（Windows 上会出现在开始菜单）
- **Safari**：菜单栏「文件 → 添加到程序坞」（或分享 → 添加到程序坞）

安装后像普通 App 一样启动（需要服务已在运行，即先执行一次启动脚本）。离线时页面仍能从本地缓存打开，但对弈/复盘依赖本地 KataGo 服务，需服务在线。

> 说明：围棋引擎必须在本机进程运行，纯离线单文件 PWA 无法承载 KataGo，因此采用「可安装 PWA + 本地启动脚本」方案；启动脚本保证随时一键拉起。

## 安装为独立应用（PWA）

洁宝是一个可安装的 PWA——在 `start-app.sh` 或生产模式启动后，可以把 http://127.0.0.1:3001 安装成独立窗口应用（自己的 Dock 图标、无浏览器地址栏）：

- **Chrome / Edge**：地址栏右侧「安装」按钮
- **Safari**：菜单栏「文件 → 添加到程序坞」（或分享 → 添加到程序坞）

安装后从 Launchpad / Dock 像普通 App 一样启动（需要服务已在运行，即先执行一次 `./scripts/start-app.sh`）。离线时页面仍能从本地缓存打开，但对弈/复盘依赖本地 KataGo 服务，需服务在线。

> 说明：围棋引擎必须在本机进程运行，纯离线单文件 PWA 无法承载 KataGo，因此采用「可安装 PWA + 本地启动脚本」方案；`scripts/start-app.sh` 保证随时一键拉起。

## DeepSeek API Key 配置

讲解功能需要 DeepSeek 官方 API Key（模型 `deepseek-v4-flash`）：

- **界面**：右上角「设置」中填写并保存——密钥仅写入本机 `data/settings.json`，只用于调用 DeepSeek 官方 API，不发送到其他任何服务器（该文件已在 `.gitignore` 中，不会进入仓库）
- **环境变量**：也可在项目根目录 `.env` 中写入 `DEEPSEEK_API_KEY=sk-...`（设置文件优先；显式清空设置即禁用讲解）
- 未配置 key 时讲解按钮置灰，不影响对弈/点目/复盘

## 架构

```
浏览器 React SPA ──WS(ws://127.0.0.1:3001)──▶ Node 服务 ──stdin/stdout JSONL──▶ katago analysis
     │                                          │                                (Metal 后端)
     └── 自绘 SVG 棋盘                           ├─REST /api/health /api/settings
     （禁入点/劫校验、                       └─fetch SSE──▶ api.deepseek.com
       胜率曲线、变着虚子）                                (deepseek-v4-flash，仅终局后)
```

npm workspaces：

| 包 | 职责 |
|---|---|
| `packages/shared` | 规则/点目/坐标/协议类型（纯函数，零 IO） |
| `apps/server` | KataGo 进程管理、对局状态机、点目、两档复盘、变着、LLM 讲解管道 |
| `apps/web` | React + Vite 前端（Zustand 状态、自绘棋盘、复盘/讲解面板） |

## 开发命令

```bash
npm test                     # 全量单测（shared + server + web 各自 vitest）
npm run typecheck            # 三个 workspace 的 tsc --noEmit（含测试文件）
npm run build                # shared dist → server dist → web dist
npm run test -w @jiebao/server && npm run build -w @jiebao/server
node scripts/smoke-game.mjs  # 端到端冒烟（本地起服务 + mock DeepSeek，约 42 步断言）
node scripts/smoke-engine.mjs # 引擎层冒烟（进程管理/崩溃恢复）
```

## 已知边界

- 变着探索仅支持主谱前缀（不支持分支树深入）
- 讲解数据口径：一律黑方视角 + 开局贴目原值；大模型输出仅供参考，胜率与目差数据来自 KataGo 本地引擎

## 许可

本项目采用 [MIT License](LICENSE)。KataGo 引擎与模型权重安装/下载自官方源，遵循其各自官方许可条款。
