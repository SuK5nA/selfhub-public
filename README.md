# Selfhub

个人工作台与受控编码中枢：**云端中枢（对象库 + 事件流 + 能力注册表 + AI 编排）+ 桌面客户端（受控本地工作区、只读/验证命令执行与本地模型推理）**。

---

## 核心特性

- **统一动作与事件审计**
  - 所有写操作统一经 `POST /api/actions/:name` 执行，参数由 Zod 定义并自动导出 JSON Schema，与操作记录在同一数据库事务内写入不可变事件流。
  - 删除采用软删除，支持按事件序号撤销；并发编辑保留冲突副本而非静默覆盖。
- **Warm Focus 个人工作台**
  - **Bento 首页概览**：聚合待办快捷录入、AI 多步运行状态、待审批提醒、本机服务健康、最近笔记与同步游标。
  - **笔记（Split View）**：基于稳定 `block_id`（ULID）的块级编辑、WebSocket 增量实时同步、冲突副本提示与离线只读缓存。
  - **任务与活动中心**：任务分段筛选与快捷撤销；集中式审批中心与时间线审计流水。
  - **服务监控与连接器**：通过桌面运行时探测内网服务并支持 ntfy 故障/恢复推送；GitHub 只读 Issue 同步。
- **受控 Coding Harness**
  - **工作区绑定与代码探索**：支持绑定已登记工作区并注入目录与 `git status` 摘要；支持大文件按行号分段读取、`workspace.outline` 导出符号大纲（Repo Map）、只读 `git diff` / `git log` / `git show` / `rg` / `ls` 与并行只读子调研（`workspace__research`）。
  - **审批、实时终端与回滚**：修改文件（`workspace.write` / `workspace.patch`）与受控验证（`workspace.verify`）需人工审批，审批前内嵌红绿 Diff 预览；命令输出通过 WebSocket → SSE 实时滚动显示；每次写入自动保留写前快照，支持单文件或整轮 Run 一键批量回滚。
  - **安全护栏**：步数、工具调用次数与单次费用上限控制，支持随时中断（`run.abort`）；严禁路径越界与非白名单命令/参数，环境变量严格隔离凭据。
- **桌面客户端与本地模型**
  - Electron Windows 客户端内置本地服务桥接、托盘驻留、自动更新与本地模型对话接入（对话记录可同步云端）。

---

## 目录结构

```text
Selfhub/
├── shared/    # 跨端共享的 Zod Schema、类型定义与命令白名单规则
├── server/    # Fastify 5 API、Prisma 6 数据层、能力注册表、AI 循环与同步流
├── web/       # React 18 + Vite 6 + React Router 7 前端界面（含 PWA 离线壳）
├── desktop/   # Electron 桌面客户端、本地文件/命令执行器、服务探测与自动更新
└── deploy/    # 生产备份、校验与反向代理配置模板
```

---

## 技术栈

- **运行时与包管理**：Node.js `>= 22.12`、pnpm `12.x` Monorepo、TypeScript（`strict: true`）
- **后端与数据库**：Fastify 5、`@fastify/websocket`、Prisma 6、PostgreSQL 16（含 `pg_trgm`）、Argon2id + `jose` JWT
- **前端与桌面**：React 18、Vite 6、React Router 7、Electron 45、`electron-builder`、`electron-updater`

---

## 本地开发快速开始

1. **安装依赖与构建共享包**

   ```bash
   pnpm install
   pnpm --filter @selfhub/shared build
   ```

2. **配置环境变量**

   复制根目录 `.env.example` 为 `.env`，按本地环境填写数据库连接（`DATABASE_URL`）、JWT 密钥（`AUTH_JWT_SECRET`）及模型网关配置（切勿提交 `.env`）。

3. **启动数据库并初始化账号**

   ```bash
   pnpm db:up
   pnpm --filter @selfhub/server db:deploy
   pnpm auth:init
   ```

4. **启动前后端开发服务**

   ```bash
   # 终端 1：后端 API（默认 http://127.0.0.1:3000）
   pnpm dev:server

   # 终端 2：前端界面（默认 http://localhost:5173）
   pnpm dev:web
   ```

---

## 构建与测试

```bash
# 全仓构建与类型检查
pnpm -r build
pnpm --filter @selfhub/web typecheck
pnpm --filter @selfhub/desktop typecheck

# 服务端全量测试（需本地 PostgreSQL 在线）
pnpm test

# 桌面端单元测试
node --test desktop/test/workspace.test.mjs desktop/test/workspace-exec.test.mjs desktop/test/service-probe.test.mjs desktop/test/local-model.test.mjs

# 浏览器端到端回归（需本地 PostgreSQL 与 Edge）
pnpm test:a5-sync
pnpm test:a6-flow
```
