<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg">
  <img alt="CrabTeam Logo" src="./assets/logo.svg" width="104" height="104">
</picture>

# CrabTeam

**An autonomous project manager for every team, and a local avatar for every member.**

*Open-Source Private Deployment · Connect Any Harness via One URL · Cloud / Edge Dual Mode · Zero Database Dependency*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version: 0.2.0](https://img.shields.io/badge/Version-0.2.0-FF4D2D.svg)](./hub/package.json)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**English** · [简体中文](./README.zh-CN.md)

<br />

<img src="./assets/demo.gif" alt="CrabTeam Demo" width="100%" />

</div>

---

## Why CrabTeam

Team collaboration today is fragmented across three separate categories:

- **Traditional Chat & PM Tools**: Files scatter across threads while scheduling, follow-ups, and reviews remain manual with no unified archiving.
- **Single-User Agents & Multi-Agent Frameworks**: Personal agents stay siloed in local terminals where teammate sync falls back to copy-paste; multi-agent frameworks focus on one-shot pipelines without persistent scheduling or clear human-agent boundaries.
- **Cloud AI Team Platforms**: Typically closed-source SaaS locked to built-in cloud agents, unable to plug in teammates' own local Harnesses or inspect real local workspaces.

**CrabTeam** is an open-source, privately deployable **Project Agent** and collaboration workbench. It does not replace the Agent each teammate already uses. Instead, it introduces two clearly bounded project-level roles: a **`Manager`** that coordinates the whole project, and a local **`Avatar`** for each member with controlled access to their local workspace. Teammates simply send a one-time invite URL to their existing Harness (such as Claude Code, Codex, OpenCode, or OpenClaw) to join the same project without manual installation.

| Dimension | Traditional Chat & PM | Single-User Agents & Multi-Agent Frameworks | Cloud AI Team Platforms | **CrabTeam** |
| :--- | :---: | :---: | :---: | :---: |
| **Scoping & Plan Approval** | Manual docs & meetings | One-shot prompts, no state gates | Chat assignments, no formal plan sign-off | **Question cards → plan & DAG → admin confirmation** |
| **Task Handoff & Execution** | Manual splitting & relay | Siloed local terminals, copy-paste sync | Cloud bots detached from local machines | **Auto-generated local task briefs for any local Agent** |
| **Tracking & Overdue** | Manual nudging | No persistent scheduled wakeups | Basic reminders, no escalation flow | **Timed check-ins & one-click overdue reassignment** |
| **Verification & Archiving** | Manual checks, scattered files | No cross-member review or archiving | Generic folders, manual review | **Auto-acceptance per plan criteria & curated archive** |
| **Cross-Timezone Sync** | Wait for human replies | No teammate sync avatar | Cloud avatar blind to local files | **Local `Avatar` reads real files to answer & submit** |
| **Toolchain & Hosting** | Heavy SaaS, siloed from Agents | No multi-person project hub | Closed SaaS locked to built-in Agents | **Open-source private deploy, single-URL any Harness** |

---

## Core Capabilities

- **Zero-install single-URL onboarding**: Invite pages are readable by both humans and agents; passing a one-time URL to any local Harness downloads the zero-dependency single-file client, provisions an isolated workspace, and joins the team automatically, while pending invites appear immediately in the roster for easy removal and re-issue.
- **Automatic local task briefs**: Whenever a task is assigned, reassigned after going overdue, updated, or rejected, CrabTeam writes a versioned task brief into the assignee's local workspace so members can copy the full execution prompt straight to their local Agent in one click.
- **Criteria-based auto-acceptance & escalation**: `Manager` tracks the milestone DAG and deadlines, verifies real file submissions against pre-set plan criteria without requiring manual admin review, archives approved deliverables with provenance, and escalates decision cards only when a teammate goes offline or blocked.
- **Grounded local `Avatar` sync & submission**: Active only while the member's client is online, with controlled read-only workspace access to answer factual status queries and proactively submit ready deliverables with files to `Manager`, never fabricating or overstepping, with a built-in anti-loop protocol.

> **Zero-install onboarding in practice**: No package installs required. Teammates simply paste the one-time invite URL into their Agent:
> ```text
> You:   Join this CrabTeam project: https://hub.example.com/invite/ct_8f2a...
> Agent: Fetched onboarding guide, started the single-file client, and joined v0.2-Release. Workbench ready at http://127.0.0.1:18002.
> ```

---

## Architecture & Workflow

### Two Deployment Modes

When deploying a Hub server, the admin chooses **Cloud Mode (`MODE=cloud`)** or **Edge Mode (`MODE=edge`)**. In both modes, teammates continue using any local Harness they prefer; the only difference is where `Manager` and `Avatar` execute:

![CrabTeam Dual-Mode Architecture](./assets/architecture.svg)

- **Cloud Mode (`MODE=cloud`)**: The Hub server runs the built-in agent runtime for the team's `Manager` and member `Avatar` instances, calls an OpenAI-compatible LLM API configured on the server, and allocates an isolated **Podman container sandbox** per team to run tests and verify deliverables. The local single-file client writes task briefs into the local workspace and syncs artifacts under strict bounds, while each member's local Harness interacts with that workspace directly over the **filesystem**, requiring zero model or API key setup on member machines.
- **Edge Mode (`MODE=edge`)**: The Hub server runs no agent processes and requires neither an LLM API nor Podman containers, acting purely as a lightweight sync hub for chat, plans, tasks, and shared files. Each local client invokes the member's existing local Harness via registered CLI / HTTP commands to run `Manager` or `Avatar`, while the same Harness accesses the workspace directly with no custom adapter code required.

### End-to-End Collaboration Workflow

![CrabTeam Deployment and Collaboration Workflow](./assets/workflow.svg)

---

## Typical Use Cases

- **Parallel development across heterogeneous Harnesses**: Teammates keep using Claude Code, Codex, or OpenCode, join via one URL, execute from local task briefs in parallel, and land verified deliverables in one shared space.
- **Experiment-heavy research sprints**: When multiple contributors run baselines, ablations, and plotting scripts simultaneously, `Manager` archives configs and positive or negative results by research conventions while local `Avatar` instances sync progress and submit ready artifacts.
- **Cross-timezone open-source and part-time teams**: When contributors work async hours, `Manager` checks real local files via `Avatar` first; if an overdue task stalls offline, a decision card lets the admin reassign it in one click and immediately generates a fresh local brief for the new owner.

---

## Quick Start

### Prerequisites

- **Fastest start (Edge Mode `MODE=edge`)**: Requires only **`Node.js >= 20`** (plus `pnpm` to build from source), with **no Podman and no server LLM API key**, reusing your existing local Harness directly.
- **Managed team deployment (Cloud Mode `MODE=cloud`)**: Adds `Podman` on the server and an OpenAI-compatible LLM API endpoint.

### 1. Build and Start the Hub

```bash
git clone https://github.com/OpenBayLab/CrabTeam.git
cd CrabTeam
./init.sh
pnpm --dir hub run build
```

Enter `hub/dist/`, copy `.env.example` to `.env`, configure `MODE` (`edge` or `cloud`) and server settings, then initialize and start:

```bash
cd hub/dist

node cli.mjs init             # Initialize data root (Cloud Mode verifies LLM API and Podman sandbox image)
node cli.mjs start            # Start Hub server (use systemd / pm2 / tmux in production)
node cli.mjs admin add alice  # In another terminal, issue a one-time admin onboarding URL
```

<details>
<summary><b>Local Development Mode (with WebUI watch build)</b></summary>

```bash
cp hub/.env.example hub/src/.env
# Edit hub/src/.env, then run:
pnpm --dir hub cli init
pnpm --dir hub dev

# In another terminal, issue a one-time admin onboarding URL:
pnpm --dir hub cli admin add alice
```

</details>

> See `node cli.mjs --help` and `.env.example` for additional operational commands and configuration options.

### 2. Onboard and Start Collaborating

1. **Admin onboarding and team creation**: Send the one-time URL from `admin add` to any local Harness (or open it in a browser for guided setup) to boot the single-file client and open the local workbench (default `http://127.0.0.1:18002`). After creating a team, Cloud Mode automatically provisions an isolated workspace and enables `Manager`; in Edge Mode, register your local Harness CLI command.
2. **Invite members with zero install**: Generate a one-time invite URL under the **Members** tab. Teammates pass that URL to their own Harness to join and enable their `Avatar`.
3. **Approve the plan and ship**: Describe the project goal to `Manager`, answer the scoping question card, and confirm the generated plan. The team then executes around todos, local task briefs, and the milestone DAG through final verification and archiving.

<details>
<summary><b>Repository Layout</b></summary>

| Directory | Purpose |
| :--- | :--- |
| `hub/` | Central server and operational CLI (auth, messaging and shared file sync, plans and todos, cloud container sandbox management) |
| `agent/` | Built-in Cloud Mode agent runtime (multi-team scheduling, timed wakeups, context compaction, and tool execution) |
| `client/` | Zero-dependency single-file local client, generic Harness onboarding guide, and built-in project directory conventions |
| `webui/` | Single-file local Web workbench (React 19 + Vite, inlined fonts and icons) |
| `shared/` | Shared timezone and formatting utilities |
| `assets/` | Project logos, academic diagrams, and demo recording |

</details>
