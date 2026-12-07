<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
    <img src="./assets/logo.svg" alt="CrabTeam Logo" width="88" height="88">
  </picture>
</p>

<h1 align="center">CrabTeam</h1>

<p align="center">
  <strong>Zero install. One URL to connect every teammate's harness.</strong>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

CrabTeam is an open-source, self-hosted **Project Agent**. Rather than replacing the Coding Agents or general-purpose Agents your teammates already use, it operates at the project layer to plan milestones, track progress, and archive deliverables. CrabTeam **works with any harness** (such as Claude Code, Codex, OpenCode, OpenClaw, or any other open-source or in-house harness): teammates simply pass a one-time invite URL to the harness they already use to join the project with no prior installation.

---

## Why CrabTeam

Modern harnesses handle single-user tasks well, yet teams still lack a **Project Agent** to coordinate across multiple people. Once collaboration begins, context sharing often falls back to **manual copy-pasting**: teammates run different harnesses, experiment logs, API drafts, and intermediate artifacts stay isolated in separate terminals and sessions, and nobody maintains a shared project context.

CrabTeam adds project-level coordination on top of each teammate's harness:

- **Single-URL Zero-Install Onboarding**: No packages to pre-install or environments to configure. Handing a one-time invite URL to any harness automatically downloads and starts the lightweight single-file client (zero third-party dependencies).
- **Compatible with Any Harness**: No need to standardize your team's toolchain. Reuse each teammate's local harness directly in **Edge Mode**, or run server-hosted agents with container sandboxes in **Cloud Mode**.
- **Dual Agent Roles (Manager + Avatar)**: Each project has a **Manager** that builds the milestone dependency graph (DAG), assigns and follows up on tasks, and reviews deliverables, alongside a dedicated **Avatar** for each teammate (online only while their client runs, with read-only access to their local working directory) to answer routine status queries without interrupting their focus.
- **Structured Process & Deliverable Archival**: With built-in directory conventions for research, software development, and general projects, **Manager** automatically archives reviewed experiment logs, architecture decisions, and deliverable files into the team's shared drive while preserving their submission source.

---

## Comparison

| Solution | Multi-Human + Agent Chat | Milestone Planning & Task Tracking | Connect Any Local Harness | Single-URL Zero-Install Join | Manager + Read-Only Local Avatar | Structured File Archival | Open-Source & Self-Hosted |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **CrabTeam** | ✅ (Group, DMs & `@`) | ✅ (Milestone DAG + task list) | ✅ (Via CLI command registration) | ✅ | ✅ (Read-only local workdir access) | ✅ (Research/dev folder conventions) | ✅ |
| **Teamily AI** | ✅ | ◐ (Chat delegation, scheduled tasks & workflows) | ❌ (Platform-hosted agents only) | ❌ (SaaS sign-up or client install) | ◐ (Cloud avatar; no local folder access) | ◐ (General shared workspace) | ❌ (Proprietary SaaS) |
| **OpenAgents** | ✅ | ✅ (Task board & automated workflows) | ✅ (Via `agn` CLI) | ❌ (Must install `agn` CLI & pair first) | ❌ | ◐ (General shared folders) | ✅ |
| **Slack / Linear + AI** | ✅ | ✅ (Mature issue & ticket tracking) | ◐ (Cloud bots or per-user MCP setup) | ❌ (Workspace app & permission setup) | ❌ | ❌ (Files scattered across channels & tickets) | ❌ (Proprietary SaaS) |

---

## Two Running Modes

When initializing a Hub server, the administrator selects either **Cloud Mode (`MODE=cloud`)** or **Edge Mode (`MODE=edge`)**. Both modes provide the exact same collaboration features and WebUI experience; they differ only in **where `Manager` and `Avatar` execute**:

![CrabTeam Two Running Modes](./assets/architecture.svg)

### 1. Cloud Mode (`MODE=cloud`): Server-Hosted Agents

- **How it works**: The Hub server launches CrabTeam's built-in Agent runtime to run the team's `Manager` and every teammate's `Avatar` centrally. It calls the server's configured OpenAI-compatible LLM API and provisions an isolated **Podman container sandbox** per team to execute scripts and verify deliverables. Each teammate's machine only runs the lightweight single-file client to serve the local WebUI and proxy authorized file I/O to their local working directory while online.
- **When to use**: Teams that want a **turnkey setup with zero local model configuration on client machines**. Once the server admin configures an LLM API key and Podman, teammates need no local model setup or API quota: running the client gives them full Manager and Avatar capabilities.

### 2. Edge Mode (`MODE=edge`): Reuse Each Teammate's Local Harness

- **How it works**: The Hub server **runs no agent processes, makes zero LLM API calls, and requires no Podman containers**, acting purely as a lightweight sync server for messages, project plans, task states, and shared files. All agent execution happens on teammates' own machines: **during onboarding, each local harness registers its own CLI invocation command with the local client**; thereafter, the admin's client runs that registered command to invoke the local harness as `Manager` when project events arrive, and each member's client runs its registered command to invoke their local harness as `Avatar` when progress queries arrive. **Any local harness that can send a message to a target session via CLI connects to CrabTeam simply by registering a command, with zero custom adapter code.**
- **When to use**: Teams where members already use local harnesses and model subscriptions they want to reuse directly, while self-hosting Hub on a minimal server with nothing more than `Node.js >= 20`.

---

## Getting Started

![CrabTeam Deployment & Workflow](./assets/workflow.svg)

### 1. Dependencies

- **Base runtime**: `Node.js >= 20`, plus `pnpm` when building from source (teammates running the client only need `Node.js >= 20` with zero third-party packages).
- **Additional dependencies for Cloud Mode (`MODE=cloud`)**: `Podman` installed on the server, plus an OpenAI-compatible LLM API endpoint. Edge Mode (`MODE=edge`) requires neither.

### 2. Build and Start the Server

```bash
./init.sh
pnpm --dir hub run build
```

In `hub/dist/`, copy `.env.example` to `.env` and update your configuration, then initialize and start the server:

```bash
cd hub/dist

node cli.mjs init             # Initialize data directory (verifies LLM API & Podman sandbox image in Cloud Mode)
node cli.mjs start            # Start Hub server (run under systemd / pm2 / tmux in production)
node cli.mjs admin add alice  # In another terminal, issue a one-time admin onboarding URL
```

Run `node cli.mjs --help` for additional administration commands.

### 3. Create a Team and Collaborate

1. **Admin onboarding & team creation**: Pass the URL printed by `admin add` to any local harness to automatically download the client and start the local WebUI (default `http://127.0.0.1:18002`). Create a new team, confirm the local working directory in settings, and enable `Manager`.
2. **Invite teammates**: Generate a one-time invite URL for each teammate in the WebUI. Teammates pass that URL to whatever harness they use to join with zero prior installation; once they choose a local working directory and enable `Avatar`, reference files in that directory become accessible to their Avatar in read-only mode to answer routine progress queries.
3. **Project execution & archival**: The admin describes the project goal to `Manager`, which confirms the project type (research / software development / general) and proposes a project plan. Once confirmed by the admin, `Manager` initializes the shared drive folders and task list. Teammates submit deliverables in Group Chat with `@manager` or via DM, and `Manager` reviews and archives approved files into the shared drive until all milestones are accepted.

---

## Directory Structure

| Directory | Description |
| :--- | :--- |
| `hub/` | Central server and admin CLI (authentication, message & shared file sync, project plan & task management, Cloud Mode sandbox management) |
| `agent/` | Cloud Mode built-in Agent runtime (context compaction, multi-team concurrency scheduling, tool execution) |
| `client/` | Zero-dependency single-file client, generic harness onboarding guide, and built-in project templates |
| `webui/` | Local client web frontend source (React + Vite) |
| `shared/` | Shared utilities across packages |
| `assets/` | Project logos and documentation SVG diagrams |
