# Selfhub P1 Electron 打包方案 v0.1

## 首版目标

在 Windows x64 上交付可安装的 Selfhub 桌面客户端。用户从桌面或开始菜单启动，使用现有账号登录，在「设备管理」看到桌面客户端，打开已有笔记，并收到手机发来的更新。托盘、开机启动、自动更新及本地运行时属于后续 P1 步骤。 [Selfhub 架构设计 `12 P1、`16.7](./Selfhub-架构设计-v0.6.md)

## 打包设计

| 部分 | 实现方案 |
| --- | --- |
| 工作区结构 | 新增 `desktop/` 工作区包 `@selfhub/desktop`，存放 Electron 主进程、打包配置和 Windows 构建脚本。`web/` 增加独立的桌面构建模式，复用现有 React 页面和路由。 |
| 界面加载 | 从安装包内的 `app.asar` 读取 HTML、JS、CSS 和图标。Electron 在专用会话中为 Selfhub 的 HTTPS origin 提供本地静态资源。应用路由回退到本地 `index.html`，缺失静态资源返回 `404`。桌面构建跳过 PWA Service Worker 注册，界面随安装包版本更新。 |
| 登录与设备 | 复用 `/api/auth/login`、`/api/auth/refresh` 和设备登记。Electron 使用独立的持久会话保存 `Secure`、`HttpOnly`、`SameSite=Strict` Cookie，短期访问令牌继续存放于页面内存。生产版本已识别 `Electron/` 或 `SelfhubDesktop/`，可把客户端登记为 `desktop`。 |
| API 与实时同步 | `/api/*` 使用现有生产 HTTPS 接口，AI 的 SSE 响应按流转发。事件连接沿用同源 `wss`，保留服务端 Origin 校验、断线重连和事件补拉。 |
| 权限隔离 | 渲染进程使用 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false` 和 `webSecurity: true`。窗口导航、请求和弹窗按用途限制。后续只读工作区的本地文件能力通过架构规定的白名单 IPC 接入。 |
| Windows 安装 | 用 NSIS 生成完整的 Windows x64 单用户 `.exe` 安装包，提供桌面快捷方式、开始菜单快捷方式和标准卸载入口。首版建议交付未签名的本机验收包，附 SHA-256。Windows 安全策略可能阻止启动，签名和对外分发另行决定。 |

实现顺序是先用最小 Electron 窗口验证 Cookie 持久化、登录续期、SSE 和 WebSocket，再生成正式验收包。当前网页使用相对路径请求 API，生产服务要求安全 Cookie 和同源 WebSocket。打包验证必须覆盖「登录 → 完全退出 → 重开恢复会话」以及 WebSocket `101` 后收到 `ready`。 [登录与设备代码](./server/src/auth.ts) · [WebSocket 路由](./server/src/event-stream.ts) · [Electron 协议处理](https://www.electronjs.org/docs/latest/api/protocol/) · [Electron 安全配置](https://www.electronjs.org/docs/latest/tutorial/security/) · [NSIS 配置](https://www.electron.build/docs/nsis/) · [Windows 签名与 SmartScreen](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation)

## 确切依赖清单

首版申请新增两项直接 npm 依赖，均放在 `@selfhub/desktop` 的 `devDependencies` 中。版本精确固定，解析出的依赖树随 `pnpm-lock.yaml` 提交。

| 依赖 | 固定版本 | 用途 |
| --- | --- | --- |
| `electron` | `45.6.1` | 提供桌面窗口、Chromium、独立会话及网络接口。安装包自带 Electron 运行时。 [官方发布](https://releases.electronjs.org/release/v45.6.1) |
| `electron-builder` | `26.18.1` | 生成 Windows x64 NSIS 安装包。 [npm 版本记录](https://www.npmjs.com/package/electron-builder?activeTab=versions) |

构建复用当前 Node.js `24.20.0`、pnpm `12.26.0` 以及仓库已有的 React、Vite 和 TypeScript。打包流程下载 Electron 的 Windows 二进制及 NSIS 构建工具，验收电脑直接运行交付的安装包。

## 验收方式

### 构建与交付

首版实现及锁文件提交后，从干净检出运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @selfhub/web typecheck
pnpm --filter @selfhub/web build
pnpm --filter @selfhub/desktop package:win
```

`package:win` 先生成桌面模式的 React 静态产物，再调用 `electron-builder --win nsis --x64 --publish never`。交付 `.exe`、安装包 SHA-256、应用版本和 Git commit。

### Windows 实机验收

| 验收项 | 操作与通过标准 |
| --- | --- |
| 安装和启动 | 在 Windows x64 普通用户环境用 `Get-FileHash -Algorithm SHA256` 核对安装包。安装后双击桌面或开始菜单图标，窗口正确打开。再次启动时聚焦现有窗口。 |
| 登录和设备 | 使用现有账号登录，设备名填 `Selfhub Desktop P1`。「设备管理」显示 `desktop` 类型的设备。完全退出后在线重开，能恢复同一会话，设备列表条数保持一致。 |
| 笔记和同步 | 打开已有笔记并刷新详情页。桌面保持在线，手机新建带 `P1-desktop-` 前缀的测试笔记，桌面在 3 秒内显示，记录实测耗时和生产事件 seq。桌面断网时，已打开的正文可读，写入口禁用。联网后自动补拉。 |
| AI 流式兼容 | 在桌面 AI 面板对测试笔记发一条只读请求，确认回复逐段显示并正常结束。 |
| 卸载 | 从 Windows「已安装的应用」卸载，核对应用和快捷方式已移除。回到网页版登录并读取原笔记。 |

## 实施审批

待用户批准 `electron@45.6.1`、`electron-builder@26.18.1` 及 Windows x64 本机验收包范围。获批后先验证 Electron 登录和实时同步，再构建并验收安装包。 [项目协作规则](./AGENTS.md)
