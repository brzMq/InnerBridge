# InnerBridge

**InnerBridge** 是一款面向个人多设备协作的跨平台桌面工具（Windows 10/11 + macOS 统一源码，同时提供手机网页端移动工作台），并内置本地受控 **MCP 服务**供个人 AI 助手（如阿序、Pi、Claude Desktop）调用。

同一套源码在 Windows 与 macOS 上自动按平台启用对应能力，通过设备发现、Ed25519 身份配对、自签 TLS 指纹固定与持久化移动信任存储建立安全边界。

---

## 核心能力一览

| 领域 | 功能摘要 |
| --- | --- |
| **设备连接与组网** | 局域网 UDP `49321` 定向广播发现、TCP `7891` 六位一次性验证码配对与双向签名解除配对、**EasyTier（v2.6.4）异地组网**（默认免管理员 `no-tun` 应用内代理 + 支持系统 SMB 的 `TUN` 模式）、远程唤醒（WOL）、一键 8 项连接诊断 |
| **远程文件与跨设备搜索** | 本机开放目录白名单（默认只读、不暴露物理绝对路径）、跨设备并发文件名搜索、文本/图片轻量预览（支持空格快捷键）、流式上传下载并统一纳入任务中心 |
| **SMB 共享与聚合挂载** | Windows 端创建/校验/自愈 SMB 共享与 `Full/Allow` 权限、提供 Ed25519 挑战认证的脱敏共享清单（口令不出网）；macOS 端按主机加密保存统一 SMB 密码、手动或用户级 LaunchAgent 自动挂载与新共享轮询 |
| **P2P 传输与手机快传** | 可信桌面设备间流式分块传输（无大小限制、SHA-256 落盘校验、文件夹默认无压缩保目录结构或可选 ZIP、实时限速、断网/重启自动续传、信任设备自动接收规则）；同时整合**电脑 ↔ 手机双向文件/文本快传**及下载次数追踪 |
| **文件同步与备份** | 多任务并发、6 位 `pairKey` 关联与签名邀请从端；支持**镜像同步**与**单向备份**（源端删除不回收目标端）两种模式；变更预览、30 天覆盖历史版本、7 天回收区、主从角色交换、空目录与高比例删除熔断保护 |
| **局域网群聊与移动工作台** | Windows 与 macOS 均内置 `7890` 服务；手机浏览器支持**快传 / 开放目录浏览 / 群聊**三合一工作台与 PWA 主屏添加；强制**可信移动设备验证**（一次性二维码/6 位配对码或桌面 4 位确认码审批，支持自定义授权有效期）；桌面群聊支持大附件一键转 P2P、交互式图片灯箱（滚轮缩放/拖拽/旋转/画廊切换/原生剪贴板复制/另存为） |
| **AI 接入（MCP）** | 默认关闭、仅监听 `127.0.0.1:7893/mcp` 的 Streamable HTTP 服务 + `mcp-stdio.js` 标准输入输出桥接；提供 **19 个工具**（13 个只读 + 6 个写操作），独立写操作开关与加密 Bearer 令牌保护 |
| **监控、消息与持久化日志** | 顶栏消息中心（同设备未读提醒自动归并计为 1，待处理请求独立计数）、统一任务中心、独立全高**运行日志**（全局拦截 IPC 错误、主进程与前端异常，落盘至 `logs/app.log` 并按 2 MB 自动轮转） |

---

## 环境要求与快速启动

- **操作系统**：Windows 10/11（x64）或 macOS（Apple Silicon / Intel）
- **Node.js**：`v24.19.0`（支持范围 `>=24.19.0 <25`，仓库提供 `.nvmrc`、`.node-version`、Volta 配置与 `preinstall`/`predev` 自动检查）
- **Electron**：`44.0.0`（内置 Node 24.18.1）

使用 `fnm` 切换版本示例：

```bash
fnm install 24.19.0
fnm use 24.19.0
node --version
```

### 方式一：一键脚本启动（推荐日常开发调试）

- **Windows**：双击 [`启动 InnerBridge.bat`](启动%20InnerBridge.bat)（必须保持 `CRLF` 换行；默认普通权限启动以支持文件拖拽，管理 SMB 共享或启用 Windows `TUN` 时请右键以管理员身份运行）。
- **macOS**：双击 [`启动 InnerBridge.command`](启动%20InnerBridge.command)。

两个脚本均会自动校验 Node 24 版本、首次安装依赖、使用国内镜像补齐 Electron 44 二进制，并启动固定在 `6300` 端口的开发模式。

### 方式二：命令行手动启动

```bash
npm install
npm run electron:ensure   # Electron 44 按需校验/下载平台二进制
npm run runtime:check
npm run dev               # 启动 Vite (127.0.0.1:6300) + Electron
```

> 国内网络下载 Electron 较慢时，可设置环境变量 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 后再执行 `npm run electron:ensure`。跨机器复制源码时**切勿复制** `node_modules`、`dist` 或 `release`。

---

## 常用校验与打包命令

```bash
npm run lint              # ESLint 代码检查（0 warning / 0 error）
npm test                  # 运行 test/*.test.mjs 全部自动化测试（需允许本地回环端口监听）
npm run build             # Vite 前端生产构建
npm run check             # 依次执行 lint + test + build
npm run build:mac         # 在 macOS 生成 release/*.dmg 与 *.zip
npm run build:win         # 在 Windows 生成 release/*Setup*.exe 安装包
npm run build:portable    # 在 Windows 生成便携包
npm run verify:easytier   # 显式运行 EasyTier 核心隔离连通性探针（可选）
```

---

## 项目目录结构

```text
InnerBridge/
├── electron/                     # Electron 主进程、后台服务与 IPC 协调
│   ├── main.js                   # 应用入口、窗口生命周期、全局异常与 IPC 错误拦截挂载
│   ├── preload.js                # contextBridge 安全暴露 window.api
│   ├── app-storage.js            # userData 目录、旧版数据迁移、配置读写与 logs/app.log 轮转日志
│   ├── service-bootstrap.js      # 发现/配对/TLS/传输/同步/群聊/移动工作台/EasyTier/MCP 统一编排
│   ├── ipc-error-logger.js       # 全局 ipcMain.handle 错误与 {ok:false,error} 自动入日志拦截器
│   ├── ipc-*.js                  # 15 个按业务域拆分的 IPC 模块
│   ├── security/pairing-service.js # TCP 7891 配对服务（同时挂载远程文件与设备指标路由）
│   ├── peer-transport.js / peer-tls-policy.js / tls-server.js
│   │                             # 统一 HTTP/SOCKS5/TLS 传输层、证书绑定校验与双协议识别
│   ├── chat-server.js / chat.html / chat-access.js / chat-storage.js
│   │                             # TCP 7890 群聊、共享清单、桌面端静默认证与移动工作台页面
│   ├── mobile-portal.js / mobile-trust.js
│   │                             # 移动端双向快传/开放目录浏览 + 持久化可信移动设备鉴权（含授权有效期）
│   ├── remote-fs-service.js      # 远程文件浏览、搜索、轻量预览与流式上传下载
│   ├── transfer-server.js / transfer-runner.js / transfer-journal.js
│   │                             # TCP 49152 P2P 原生分块传输、限速与断点续传
│   ├── sync-server.js / sync-service.js / sync-versions.js / sync-integrity.js
│   │                             # TCP 7892 多任务同步/单向备份、历史版本与完整性核对
│   ├── easytier-service.js / easytier-manifest.js / easytier-mac.js
│   │                             # EasyTier v2.6.4 SHA-256 校验下载、no-tun 与 TUN 进程管理
│   ├── mcp-server.js / mcp-stdio.js / mcp-tools/
│   │                             # 本地 127.0.0.1:7893 MCP 服务、stdio 桥接与 19 个工具实现
│   ├── windows-share-service.js / windows-share-acl.js
│   │                             # Windows SMB 共享与 ACL 校验/自愈
│   ├── mac-mount-service.js / smb-mount.js
│   │                             # macOS SMB 聚合挂载与用户级 LaunchAgent
│   ├── message-center.js / notification-bridge.js / desktop-notifications.js
│   │                             # 消息中心持久化、通知路由与系统弹窗防抖合并
│   ├── diagnostics-service.js / device-metrics.js / wol-service.js
│   └── file-jobs.js / file-worker.js # Worker 线程池（哈希、扫描、ZIP/tar、版本与回收清理）
├── core/                         # 零平台耦合纯逻辑模块（协议、加密、同步计划、任务模型等）
├── src/                          # React 19 渲染进程
│   ├── App.jsx                   # 三分组 8 入口侧边栏、顶栏消息中心、主题与错误边界
│   ├── components/               # 设备中心、远程文件、共享/挂载、P2P 传输、同步、群聊、任务、设置、日志
│   ├── lib/                      # 任务聚合、诊断跳转、群聊连接与上传、跨页面持久化 UI 状态
│   └── styles.css                # 统一亮/暗主题变量、6 级字号体系与响应式布局
├── test/                         # 56 个 Node 原生测试文件（node:test）
├── scripts/                      # 运行时版本检查、Electron 二进制补齐、便携包与 EasyTier 验证脚本
└── docs/                         # 核心项目文档（见下方导航）
```

---

## 文档导航

为避免内容重复与版本失真，项目文档已收敛合并为以下三份核心文档：

1. **[项目使用指南](docs/项目使用指南.md)**：面向用户与日常运维的完整手册（安装配置、设备配对、移动工作台与可信设备验证、远程文件与跨设备搜索、SMB 共享与聚合挂载、P2P 传输、文件同步与单向备份、群聊、EasyTier 异地连接、AI 接入 MCP、默认端口、本机数据目录与常见故障排查）。
2. **[架构说明](docs/架构说明.md)**：面向开发者的模块边界、安全与加密模型、服务端口协议、跨平台工程约束与维护规范。
3. **[版本更迭](docs/版本更迭.md)**：按时间倒序整理的关键版本里程碑与架构演进记录。
