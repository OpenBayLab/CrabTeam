<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
    <img src="./assets/logo.svg" alt="CrabTeam Logo" width="88" height="88">
  </picture>
</p>

<h1 align="center">CrabTeam</h1>

<p align="center">
  <strong>无需安装，一个 URL 连接团队成员各自的 Harness</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

CrabTeam 是一个开源、支持私有化部署的 **Project Agent**。它不替代成员日常使用的 Coding Agent 或通用 Agent，而是在项目层负责目标拆解、进度跟进与成果归档。CrabTeam **兼容任意 Harness**（如 Claude Code、Codex、OpenCode、OpenClaw，以及其他开源或自研 Harness），成员只需把一次性邀请 URL 发给正在使用的 Harness，即可免安装接入同一个项目。

---

## 为什么需要 CrabTeam

现在的 Harness 已能高效完成单人任务，但进入多人协作后，团队依然缺少一个统筹全局的 **Project Agent**。不同成员使用着各自的 Harness，实验记录、接口草稿与中间产物散落在彼此独立的终端与会话中，成员间的上下文同步往往退回**手动复制粘贴**，缺少持续维护的统一项目上下文。

CrabTeam 在成员各自的 Harness 之上提供项目级协作与统筹：

- **单 URL 免安装接入**：成员无需预先安装依赖包或配置环境，把一次性邀请 URL 发给正在使用的 Harness，即可自动下载并启动单文件轻量客户端（零第三方依赖），直接加入项目。
- **兼容任意 Harness**：团队无需统一工具链，既可在**端侧模式**下直接复用每位成员本地的 Harness，也可在**云侧模式**下由服务端集中运行内置 Agent 与容器沙箱。
- **双 Agent 角色（Manager + Avatar）**：每个项目设有一个统筹全局的 **Manager**，负责拆解里程碑依赖图（DAG）、分配与跟进任务、验收阶段成果；同时为每位成员配备专属 **Avatar**（仅在客户端在线时响应，只读访问成员本地工作目录），自动回复日常进度查询，减少对成员的频繁打断。
- **过程文档与交付物结构化归档**：内置科研、软件开发与通用项目的目录规范，Manager 会将审核通过的实验记录、架构决策与交付文件自动归档至团队共享空间，并保留提交来源记录。

---

## 横向对比

| 方案 | 多人 + Agent 聊天 | 里程碑规划与任务跟踪 | 接入任意本地 Harness | 单 URL 免安装接入 | Manager + 本地只读 Avatar | 交付物结构化归档 | 开源与私有化部署 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **CrabTeam** | ✅（群聊 / 私聊 / `@`） | ✅（里程碑 DAG + 任务列表） | ✅（通过登记 CLI 命令接入） | ✅ | ✅（只读访问本地工作目录） | ✅（内置科研/开发目录规范） | ✅ |
| **Teamily AI** | ✅ | ◐（对话指派、定时任务与工作流） | ❌（仅限平台内置 Agent） | ❌（需注册账号或安装客户端） | ◐（云端分身，无法访问本地目录） | ◐（通用共享工作区） | ❌（闭源 SaaS） |
| **OpenAgents** | ✅ | ✅（任务看板与自动化工作流） | ✅（通过 `agn` CLI 接入） | ❌（需预先安装 `agn` CLI 并配对） | ❌ | ◐（通用共享文件夹） | ✅ |
| **Slack / Linear + AI** | ✅ | ✅（成熟的工单与项目管理） | ◐（依赖云端 Bot 或各自配置 MCP） | ❌（需管理员配置工作区应用与权限） | ❌ | ❌（附件分散在频道与工单中） | ❌（闭源 SaaS） |

---

## 两种运行模式

部署 Hub 服务端时，管理员在初始化阶段选择 **云侧模式（`MODE=cloud`）** 或 **端侧模式（`MODE=edge`）**。两种模式的协作功能与使用体验完全一致，唯一区别在于 **Manager 与 Avatar 在哪里运行**：

![CrabTeam 两种运行模式架构图](./assets/architecture.zh-CN.svg)

### 1. 云侧模式（`MODE=cloud`）：服务端集中运行 Agent

- **工作原理**：Hub 服务端启动内置的 Agent 运行时，集中运行团队的 `Manager` 和所有成员的 `Avatar`，调用服务端配置的 OpenAI 兼容 LLM API，并为每个 Team 分配独立的 **Podman 容器沙箱**来执行脚本或验证交付物。成员电脑只运行轻量的单文件客户端，用于提供本地 WebUI，并在客户端在线时代理云端 Agent 对本地工作目录的受控文件读写。
- **适用场景**：希望**开箱即用、客户端零模型配置**的团队。服务端管理员统一配置好 LLM API Key 与 Podman 后，成员本地无需配置任何模型或 API Key，启动客户端即可使用完整的 Manager 与 Avatar 功能。

### 2. 端侧模式（`MODE=edge`）：直接复用成员本地的 Harness

- **工作原理**：Hub 服务端**不运行任何 Agent 进程、不调用 LLM API、也不依赖 Podman 容器**，仅作为轻量的消息、项目计划、任务状态与共享文件同步中心。Agent 完全在成员各自的电脑上执行：**接入时，本地 Harness 会向本地客户端登记一条自身的命令行（CLI）调用命令**；此后管理员客户端收到项目事件时，便执行该命令调用本地 Harness 运行 `Manager` 任务，普通成员客户端收到进度询问时，同样执行该命令调用本地 Harness 运行 `Avatar` 任务。**只要 Harness 支持通过 CLI 命令向指定会话发送消息，即可通过登记命令的方式直接接入 CrabTeam，无需编写任何专用适配代码**。
- **适用场景**：成员本地已有常用的 Harness 与模型订阅、希望直接复用现有工具链，同时希望在一台轻量服务器（仅需 `Node.js >= 20`）上低成本私有化部署 Hub 的团队。

---

## 使用指南

![CrabTeam 部署与协作流程](./assets/workflow.zh-CN.svg)

### 1. 环境依赖

- **基础运行环境**：`Node.js >= 20`；从源码构建另需 `pnpm`（成员端运行客户端仅需 `Node.js >= 20`，无第三方依赖）。
- **云侧模式（`MODE=cloud`）额外依赖**：服务端需安装 `Podman`，并准备兼容 OpenAI 接口的 LLM API 服务。端侧模式（`MODE=edge`）无需这两项。

### 2. 构建与启动服务端

```bash
./init.sh
pnpm --dir hub run build
```

进入 `hub/dist/`，将 `.env.example` 复制为 `.env` 并按需修改，随后初始化并启动：

```bash
cd hub/dist

node cli.mjs init             # 初始化数据目录（云侧模式会校验 LLM API 连通性与 Podman 沙箱镜像）
node cli.mjs start            # 启动 Hub 服务（生产环境可配合 systemd / pm2 / tmux 守护运行）
node cli.mjs admin add alice  # 在另一终端签发管理员一次性接入 URL
```

更多运维管理命令可通过 `node cli.mjs --help` 查看。

### 3. 创建团队与项目协作

1. **管理员接入并创建 Team**：将 `admin add` 输出的 URL 发给本地任意 Harness，即可自动下载客户端并启动本地 WebUI（默认 `http://127.0.0.1:18002`）。创建 Team 后，在设置中确认本地工作目录并启用 `Manager`。
2. **邀请成员加入**：在 WebUI 中为成员生成一次性邀请 URL。成员将 URL 发给各自正在使用的 Harness 即可免安装接入；选定本地工作目录并启用 `Avatar` 后，工作目录中的参考资料即可供 Avatar 只读访问，自动回复日常进度查询。
3. **项目推进与交付归档**：管理员向 `Manager` 描述项目目标，Manager 明确项目类型（科研 / 软件开发 / 通用）并提交项目计划；管理员确认后，Manager 自动初始化团队共享空间的目录结构与待办任务列表。此后成员在群聊 `@manager` 或私聊提交阶段成果，由 Manager 审核并归档至共享空间，直至所有里程碑完成验收。

---

## 目录结构

| 目录 | 说明 |
| :--- | :--- |
| `hub/` | 中心服务端与运维 CLI（身份鉴权、消息与共享文件同步、项目计划与任务管理、云侧容器沙箱管理） |
| `agent/` | 云侧模式内置 Agent 运行时（上下文压缩、多团队并发调度、工具执行） |
| `client/` | 零依赖单文件客户端、通用 Harness 接入说明与内置项目模板 |
| `webui/` | 客户端本地 Web 前端源码（React + Vite） |
| `shared/` | 前后端共用基础工具库 |
| `assets/` | 项目 Logo 与文档插图资源 |
