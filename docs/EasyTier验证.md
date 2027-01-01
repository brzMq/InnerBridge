# EasyTier 集成可行性验证

验证日期：2026-11-30。环境：macOS ARM64，fnm Node.js 24.19.0。

## 结论

EasyTier 可以进入 InnerBridge 的集成原型阶段。本机真实核心程序验证了结构化状态查询、直连与中继下的现有文件接收协议、UDP 公告转发、错误网络密钥隔离和节点重启后的恢复。

本次属于单机多进程、回环网络、`no-tun` 验证。没有安装系统服务、添加虚拟网卡或更改本机路由，没有连接社区公共节点。它证明传输路径可以工作，不能据此宣称已经通过 Windows/macOS 双机、互联网 NAT 穿透、系统 SMB 挂载或长期运行验收。正式界面仍保留现有 Tailscale 接入，本次没有增加 EasyTier 产品入口。

## 版本与下载校验

- 官方稳定版：`v2.6.4`，核心及 CLI 实际输出均为 `2.6.4-8428a89d`。
- 官方发布清单显示该版本发布时间为 `2026-05-12T15:25:14Z`。
- 本机包：`easytier-macos-aarch64-v2.6.4.zip`，30,174,017 字节。
- ZIP SHA-256：`4be1882d1aa36d31c1d6ba0596f2cf8a097e371f8da124212324b2e0f8df7e4b`。
- 官方直接下载超时后，通过下载加速镜像取得文件；执行前验证 ZIP 字节数及 SHA-256 与先前从 GitHub 官方 API 读取的值完全一致。镜像未作为校验信任来源。
- 官方 ZIP 内含 core、CLI、web 和 web-embed；验证只提取 core 与 CLI，没有将二进制加入仓库、依赖或应用安装包。
- 本机 `codesign -dv` 显示核心为 ad-hoc 签名、没有 TeamIdentifier。正式 macOS 分发还需处理签名、公证和安装授权。

发布数据见[官方 release API](https://api.github.com/repos/EasyTier/EasyTier/releases/tags/v2.6.4)，文件入口见[官方发布页](https://github.com/EasyTier/EasyTier/releases/tag/v2.6.4)。

## 已实际验证的项目

| 项目 | 方法 | 结果 |
| --- | --- | --- |
| 本机启动与状态 | 实际运行 core；CLI 以 `--output json peer` 查询 | 通过，能区分 `p2p` 和 `relay(2)` |
| 直连传输 | hub 的 SOCKS5 → node-a 虚拟地址 → 项目原有 `startTransferServer` | 通过 |
| 中继传输 | node-a → hub → node-b，禁止自动建立额外 P2P 连接 | 通过，两跳路由 |
| 内容完整性 | 每次随机生成 1,048,593 字节，分 5 块发送，检查接收端完成状态和文件内容 | 直连、中继、重连后均一致；接收服务同时执行原有 SHA-256 校验 |
| 应用层授权 | 已连通的网络中，用错误应用令牌读取真实传输会话 | 返回 403，组网没有绕过接收服务授权 |
| UDP 公告载荷 | 项目原有 `minimalAnnouncement` → 本地 UDP 转发 → 对端虚拟 IP → UDP 接收器 | 通过；属于显式转发，不是当前 DeviceCenter 的自动发现验收 |
| 错误网络密钥 | 第四个节点使用同名网络和不同随机密钥 | 未加入 hub 的有效节点列表，访问已有传输会话失败 |
| 断开与重连 | 停止 node-b，确认访问失败，再用原配置重启 | 恢复访问并完成新文件传输 |
| 清理 | `finally` 停止测试子进程、关闭服务并删除临时配置、源文件及接收文件 | 正常结束后清理完成 |

接收端授权使用本次随机生成的测试令牌与本机确认，未在该脚本中重做生产配对握手。所有测试服务位于同一台 Mac，因此不能将其速度当作互联网传输性能，也不能将该结果当作不同操作系统的兼容性证明。

## 对当前项目的具体影响

1. **异地发现必须抽象。** `electron/discovery-service.js` 的异地地址过滤和来源标记目前依赖 Tailscale 的 `100.64.0.0/10`。EasyTier 地址可配置，不能简单增加一个固定网段判断。需要按组网提供方保存已验证在线节点、地址和来源，向这些节点单播公告；继续保留 LAN 优先和 InnerBridge 配对。
2. **优先用独立核心进程。** Electron 主进程负责配置、启动、停止和状态查询，React 只消费经过筛选的状态。core/CLI 锁定同一版本，通过参数数组启动，网络密钥放入权限受限的配置文件，避免出现在进程命令行。CLI 的 JSON 比表格输出更适合作为第一阶段适配接口。
3. **免网卡与系统组网需要分别验收。** 本次使用 SOCKS5 和显式 UDP 转发承载项目协议。项目现有 HTTP 客户端、群聊 EventSource 和发现代码尚未自动使用这些代理。若要保持现有功能的使用方式，并支持 Finder/Windows 的系统 SMB 访问，应验证 TUN 模式和系统权限流程；不能把本次 no-tun 结果等同于全功能接入。
4. **控制端口限定本机。** 验证使用 `127.0.0.1` RPC、SOCKS5 和转发端口。锁定版本的 `--socks5` 参数实现默认绑定 `0.0.0.0`，集成时应通过配置显式设置回环地址，避免未经设计就向局域网暴露代理。
5. **网络加入和应用信任分开。** 第一阶段可用随机高强度网络凭据共享网络，加入后仍需完成 InnerBridge 配对。若要做短邀请码、单设备撤销和网络管理，还需设计凭据分发或验证上游临时凭据能力，本次没有实现这些流程。

参数及控制实现依据锁定版本的[核心配置入口](https://github.com/EasyTier/EasyTier/blob/v2.6.4/easytier/src/core.rs)、[CLI](https://github.com/EasyTier/EasyTier/blob/v2.6.4/easytier/src/easytier-cli.rs)和[配置模型](https://github.com/EasyTier/EasyTier/blob/v2.6.4/easytier/src/common/config.rs)，并通过真实二进制确认。

## 建议的实施顺序与验收条件

1. **组网适配原型：** 新增提供方接口，接入 core 生命周期、JSON 状态、网络配置和在线地址清单；保留现有 Tailscale；内置核心下载必须锁版本、校验哈希，停止时只结束应用自己启动的进程。
2. **双机系统网络验证：** 用 Windows 与 macOS 的 TUN 模式测试设备发现、配对、P2P、同步、群聊和 SMB。覆盖首次授权、权限拒绝、端口被占、IP/路由冲突、退出清理及与已有 VPN 共存。
3. **跨网验证：** 使用两个真实网络测试 NAT 穿透；验证直连失败后的自建中继回退、断网恢复、较大文件与长时间运行。中继服务器需要可达地址与带宽，不能以社区公共节点替代正式可用性验收。
4. **随软件交付：** 核对目标系统及架构、Windows 所需驱动/权限、macOS 签名公证、更新和卸载；按锁定版本整理许可证、对应源码入口和修改说明。该版本为 [LGPL-3.0](https://github.com/EasyTier/EasyTier/blob/v2.6.4/LICENSE)，以独立进程集成也需处理分发材料。

## 复现

先从上述官方发布页取得对应平台的 core 和 CLI，按官方发布清单核对压缩包 SHA-256，再将两个程序放在同一目录。本次实际验证的目录位于 `/tmp/innerbridge-easytier-v2.6.4`，临时目录可能被系统清理。

在项目根目录执行：

```bash
fnm exec --using=24.19.0 -- npm run verify:easytier -- \
  --bin-dir /tmp/innerbridge-easytier-v2.6.4 \
  --report /tmp/innerbridge-easytier-probe.json
```

脚本不自动下载或安装核心，需要可用的 `curl`（支持 `--fail-with-body`）及监听本机临时端口的权限。正常运行约需十几秒，网络超时或失败时会延长。它是显式运行的集成探针，不纳入默认 `npm test`，也不代表 Windows 上已经运行过。

最终 JSON 的 `ok` 必须为 `true`；原始实测结果保存在同目录的 `easytier-validation-result.json`。
