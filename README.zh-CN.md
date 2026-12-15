<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg">
  <img alt="CrabTeam Logo" src="./assets/logo.svg" width="104" height="104">
</picture>

# CrabTeam

**给每个团队配一位自主项目经理，给每位成员配一个本地分身。**

*开源私有化部署 · 单 URL 接入任意 Harness · 云侧 / 端侧双模式 · 零数据库依赖*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version: 0.2.0](https://img.shields.io/badge/Version-0.2.0-FF4D2D.svg)](./hub/package.json)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[English](./README.md) · **简体中文**

<br />

<img src="./assets/demo.gif" alt="CrabTeam 演示" width="100%" />

</div>

---

## 为什么需要 CrabTeam

今天的团队协作往往受限于三类割裂的方案：

- **传统 IM 与项目管理工具**：文件散落在海量聊天记录里，排期、催办与验收高度依赖人工盯防，阶段交付物缺少统一归档。
- **单人 Agent 与多 Agent 框架**：单人 Agent 局限于各自终端，跨成员同步往往退回手动复制；传统多 Agent 框架偏单次流水线，缺少持续定时推进与清晰的人机权责边界。
- **云端 AI 团队平台**：通常为闭源 SaaS 且绑定内置云端 Agent，无法复用成员各自的本地 Harness，云端分身也无法读取成员本机真实工作目录。

**CrabTeam** 是一个开源、支持私有化部署的 **Project Agent** 与团队协作工作台。它不替代成员日常使用的 Agent，而是在项目层引入清晰分工的双 Agent 角色：每个团队设有一位统筹全局的 **`Manager`**，每位成员可启用受控访问本地工作目录的 **`Avatar`**。成员只需把一次性邀请 URL 发给正在使用的 Harness（如 Claude Code、Codex、OpenCode、OpenClaw 等），即可免安装接入同一项目。

| 能力维度 | 传统 IM 与项目管理 | 单人 Agent 与多 Agent 框架 | 云端 AI 团队平台 | **CrabTeam** |
| :--- | :---: | :---: | :---: | :---: |
| **立项与计划确认** | 人工写文档反复对齐 | 单次提示词、缺状态约束 | 对话指派、缺正式计划审批 | **问答卡片 → 计划书与里程碑 DAG → 管理员确认** |
| **任务下发与执行** | 人工拆单与口头转述 | 局限单人终端、靠手动复制 | 依赖云端 Bot、难触达本机 | **自动生成本地任务书，一键交给任意本地 Agent** |
| **进度跟踪与逾期** | 人工盯进度逐一催办 | 缺少持久化定时唤醒 | 定时提醒为主、缺决策链路 | **定时跟进，逾期升级管理员一键改派或顺延** |
| **交付核验与归档** | 人工下载核对、文件散落 | 缺跨成员统一验收归档 | 通用共享空间、偏人工审查 | **按计划标准自动验收，带来源归档至共享空间** |
| **跨时区 / 异步同步** | 等待成员上线回复 | 缺少跨成员同步分身 | 云端分身、读不到本机文件 | **本地 `Avatar` 读真实工作目录据实答复与代交** |
| **工具链与部署形态** | 重型 SaaS、割裂 Agent | 缺多人项目协作中枢 | 闭源 SaaS、锁死内置 Agent | **开源私有化部署，单 URL 免安装接入任意 Harness** |

---

## 核心能力

- **单 URL 免安装入队**：邀请页面同时面向人与 Agent 设计，成员把一次性 URL 发给本地任意 Harness 即可自动下载零依赖客户端、分配隔离工作区并加入团队；未加入邀请实时显示在成员列表中，支持随时移除重发。
- **自动下发本地任务书**：每当任务分派、逾期改派、要求变更或被驳回，系统自动在成员本地工作区写入版本化任务书，展开待办即可一键复制执行指令交给本地 Agent。
- **按计划标准自主验收与升级**：`Manager` 围绕里程碑 DAG 与时间节点自动催办，仅认带实际文件的交付并按既定标准自动核验归档；成员失联阻塞时才向管理员推送一键决策卡片。
- **受控本地 `Avatar` 同步与代交**：仅在客户端在线时受控只读成员本地目录，据实回答进度问询并在产物就绪后主动带文件提交给 `Manager`，严禁编造或越权承诺，内置防双 Agent 死循环机制。

> **免安装接入体验**：成员无需敲安装命令，只需把管理员发来的一次性 URL 直接发给正在使用的 Agent：
> ```text
> 你：帮我加入这个 CrabTeam 项目：https://hub.example.com/invite/ct_8f2a...
> Agent：已读取接入指引，下载单文件客户端并加入项目 v0.2-Release，本地工作台已启动于 http://127.0.0.1:18002。
> ```

---

## 架构与工作流

### 两种运行模式

部署 Hub 服务端时，管理员可按团队资源与安全策略选择 **云侧模式（`MODE=cloud`）** 或 **端侧模式（`MODE=edge`）**。两种模式下成员均复用各自本地的任意 Harness，核心差异在于 `Manager` 与 `Avatar` 的运行位置：

![CrabTeam 两种运行模式架构图](./assets/architecture.zh-CN.svg)

- **云侧模式（`MODE=cloud`）**：Hub 服务端运行内置 Agent 运行时，集中调度团队的 `Manager` 与各成员 `Avatar`，统一调用服务端配置的兼容 OpenAI 协议 LLM API，并为每个团队分配独立的 **Podman 容器沙箱**以运行测试脚本或核验产物。成员本地单文件客户端将任务书写入本地工作区目录并受控同步产物，用户的任意本地 Harness 直接通过**文件系统**读写工作区完成开发，成员端无需配置服务端模型或 API Key。
- **端侧模式（`MODE=edge`）**：Hub 服务端不运行任何 Agent 进程，无需 LLM API 与 Podman 容器，仅作为轻量的消息、计划、任务状态与共享文件同步中心。本地客户端通过登记的 CLI / HTTP 命令直接调用成员已有的本地 Harness 运行 `Manager` 或 `Avatar`，同时由该 Harness 读写工作区目录执行任务，无需编写专用适配层。

### 端到端协作流程

![CrabTeam 部署与协作流程](./assets/workflow.zh-CN.svg)

---

## 典型应用场景

- **异构 Harness 并行研发**：成员各自继续用 Claude Code、Codex 或 OpenCode，通过单 URL 入队并按本地任务书并行交付，产出经验收后统一沉淀至共享空间。
- **实验密集型科研论文冲刺**：多人同时跑基线、消融与图表脚本时，`Manager` 按科研目录规范统一归档配置与正负结果，本地 `Avatar` 承接进度同步与就绪产出代交。
- **跨时区或兼职参与的开源项目**：成员作息错峰时，`Manager` 先向本地 `Avatar` 核查真实文件进展；遇到离线逾期则推送决策卡片，管理员一键改派后新负责人的任务书随即就绪。

---

## 快速上手

### 环境依赖

- **最快体验（端侧模式 `MODE=edge`）**：仅需 **`Node.js >= 20`**（从源码构建另需 `pnpm`），**无需 Podman、无需服务端 LLM API Key**，直接复用本机已有 Harness。
- **全托管团队部署（云侧模式 `MODE=cloud`）**：在基础环境之上，服务端额外需安装 `Podman` 并配置兼容 OpenAI 协议的 LLM API 服务。

### 1. 构建并启动 Hub

```bash
git clone https://github.com/OpenBayLab/CrabTeam.git
cd CrabTeam
./init.sh
pnpm --dir hub run build
```

进入 `hub/dist/`，将 `.env.example` 复制为 `.env` 并按需配置模式（`edge` 或 `cloud`）及服务地址，随后初始化并启动：

```bash
cd hub/dist

node cli.mjs init             # 初始化数据目录（云侧模式会校验 LLM API 连通性与 Podman 沙箱镜像）
node cli.mjs start            # 启动 Hub 服务（生产环境可配合 systemd / pm2 / tmux 守护运行）
node cli.mjs admin add alice  # 在另一终端签发管理员一次性接入 URL
```

<details>
<summary><b>本地开发模式（含 WebUI 热构建）</b></summary>

```bash
cp hub/.env.example hub/src/.env
# 编辑 hub/src/.env 后执行：
pnpm --dir hub cli init
pnpm --dir hub dev

# 在另一终端签发管理员一次性接入 URL：
pnpm --dir hub cli admin add alice
```

</details>

> 更多运维子命令与配置项说明，请直接查阅 `node cli.mjs --help` 与 `.env.example`。

### 2. 接入工作台并开始协作

1. **管理员接入并创建团队**：将 `admin add` 输出的一次性 URL 发给本地任意 Harness（或在浏览器打开按指引操作），自动启动单文件客户端并访问本地工作台（默认 `http://127.0.0.1:18002`）。创建团队后，云侧模式会自动配置隔离工作区并启用 `Manager`；端侧模式按引导登记本地 Harness CLI 命令即可。
2. **邀请成员免安装入队**：在工作台「成员」页签为成员生成一次性邀请 URL。成员把 URL 发给各自正在使用的 Harness 即可完成接入并启用 `Avatar`。
3. **确认计划并推进交付**：在会话中向 `Manager` 描述项目目标，回答立项问答卡片并确认项目计划后，团队即可围绕待办任务、本地任务书与里程碑 DAG 持续推进直至验收归档。

<details>
<summary><b>项目目录结构</b></summary>

| 目录 | 说明 |
| :--- | :--- |
| `hub/` | 中心服务端与运维 CLI（身份鉴权、消息与共享文件同步、项目计划与待办管理、云侧容器沙箱调度） |
| `agent/` | 云侧模式内置 Agent 运行时（多团队并发调度、定时唤醒、上下文压缩与工具执行） |
| `client/` | 零依赖单文件本地客户端、通用 Harness 接入说明与内置项目目录规范 |
| `webui/` | 客户端本地单文件 Web 工作台（React 19 + Vite，内联字体与图标） |
| `shared/` | 前后端共用基础工具库 |
| `assets/` | 项目 Logo、学术架构插图与演示动图资源 |

</details>
