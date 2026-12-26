# Implementation Specification: OpenCode AWS Bedrock Sandbox on ECS Fargate

## 1. Overview

This document specifies the architecture, container design, CI/CD pipelines, and AWS CDK (TypeScript) infrastructure for running **OpenCode** with **Amazon Bedrock** inside **AWS Fargate** containers, accessed interactively from a local VS Code client via **VS Code Remote Tunnels**.

The design optimizes for **near-$0 idle cost**, **ephemeral stateless sandboxes**, and **layered developer images**:
1. **Zero Idle Compute & Storage**: No EFS and no always-on services. Containers are recreated fresh whenever a development session starts, auto-terminate after **30 minutes of inactivity** via a baked-in idle watchdog ($0 extra AWS cost), and leave zero data behind when stopped. All persistent work lives in Git/GitHub.
2. **Near-$0 Networking**: Public-subnet-only VPC (`natGateways: 0`, no VPC Endpoints) with a Security Group that **blocks all inbound traffic** and **allows outbound traffic**.
3. **GitHub Container Registry (`ghcr.io`) Only**: All sandbox container images are stored exclusively in GHCR (no Amazon ECR).
4. **GitHub Actions CI/CD**: Both CDK infrastructure deployment and sandbox image baking are orchestrated by GitHub Actions using a dedicated, scoped AWS IAM User whose access keys are created by a local bootstrap shell script and stored in GitHub Actions Secrets.
5. **AWS CodeBuild for Docker**:
   - **Sandbox Image Baking**: A CDK-managed CodeBuild Batch project builds the layered `base` -> parallel workflow images (`wails3`, etc.) and pushes them to `ghcr.io`.
   - **In-Sandbox Docker Workflows**: Because Fargate cannot run Docker-in-Docker, a dedicated CDK-managed CodeBuild project + ephemeral S3 staging bucket + pre-installed container script lets OpenCode and developers ship source files from the running container to S3 and execute Docker builds/tests in CodeBuild.
6. **Baked Ways of Working Context**: Markdown files baked into the container instruct OpenCode on Ways of Working, GitHub CLI authentication via AWS Secrets Manager, remote Docker builds via S3 + CodeBuild, the 30-minute idle auto-shutdown watchdog, and ephemeral Git checkpoint workflows.

### 1.1 Goals
- Implement all infrastructure, configuration, Lambda handlers, and tests in **TypeScript** (`strict: true`, Node.js 22 LTS + AWS CDK v2), paired with minimal Bash shell scripts for session startup/shutdown, container glue, and IAM bootstrap.
- Run isolated, stateless developer sandboxes on AWS Fargate with **zero inbound network ports** (outbound-only connectivity via VS Code Remote Tunnels).
- Provide a single-command **session startup shell script** (`./scripts/start-sandbox.sh`) to run at the beginning of each coding session that launches the chosen workflow container and prints the VS Code Tunnel login prompt directly in the terminal.
- Authenticate OpenCode to Amazon Bedrock using **ECS Task IAM Roles** (short-lived SigV4 credentials; zero static AWS access keys).
- Provision a placeholder **AWS Secrets Manager** secret via CDK (populated manually by the user after deployment) to authenticate `gh` CLI inside the container and pull/push private images on `ghcr.io`.
- Support a **Base Image** (`opencode-base`) and multiple extensible **Workflow Images** built on top of it (e.g., `opencode-wails3` with Go + Wails v3 CLI).
- Enable Docker build workflows from inside Fargate sandboxes using a ready-made CLI script (`cb-docker-build`) that uploads container source files to S3 and runs a CDK-managed AWS CodeBuild project.
- Deploy all infrastructure and trigger all image builds via **GitHub Actions**.
- Automatically shut down idle Fargate tasks after **30 minutes** of inactivity using a baked-in container watchdog (no extra AWS services required).
- Send an **Amazon SNS email alert** whenever any sandbox Fargate task has been running for more than **6 hours** (safety net against stuck loops, `keepalive`, or disabled watchdogs).
- Keep monthly idle AWS cost as close to **$0** as possible (~$0.40/month baseline for a single Secrets Manager secret).

### 1.2 Non-Goals
- Running Docker-in-Docker (`dockerd`) inside Fargate tasks.
- Persisting local files, IDE state, or workspaces on EFS/EBS during idle periods.
- Hosting Amazon ECR repositories, NAT Gateways, or load balancers (ALB/NLB).

### 1.3 High-Level Architecture

```mermaid
flowchart LR
    subgraph Local["Developer Workstation"]
        VSC["VS Code Desktop\n(Remote - Tunnels)"]
        CLI["Start / Stop CLI\n(aws ecs run-task)"]
    end

    subgraph GitHub["GitHub"]
        Repo["Git Repositories"]
        GHA["GitHub Actions\n(IAM Access Keys in GH Secrets)"]
        GHCR["GitHub Container Registry\n(ghcr.io images only)"]
        Relay["VS Code Tunnel Relay"]
    end

    subgraph AWS["AWS Account (CDK Managed, ~$0 Idle Cost)"]
        SM["AWS Secrets Manager\n(GitHub Token Secret)"]
        S3["S3 Staging Bucket\n(1-day auto-expire)"]

        subgraph Build["AWS CodeBuild"]
            CBBake["CodeBuild: Image Baker\n(Batch DAG: base -> workflows)"]
            CBDocker["CodeBuild: Docker Workflows\n(In-sandbox docker builds)"]
        end

        subgraph VPC["Public-Only VPC (0 NAT Gateways)"]
            ECS["Ephemeral Fargate Task\n(Zero Inbound / Allow Outbound)\n+ cb-docker-build script"]
            Role["ECS Task IAM Role\n(Bedrock + S3 Staging + CodeBuild)"]
        end

        CW["CloudWatch Logs"]
        Bedrock["Amazon Bedrock\n(Foundation Models)"]

        subgraph Alerts["Long-Running Task Alert ($0)"]
            EB["EventBridge Schedule\n(every 30m)"]
            AlertFn["Lambda Checker\n(runtime > 6h)"]
            SNS["Amazon SNS Topic\n(Email Alert)"]
            EB --> AlertFn --> SNS
        end
    end

    GHA -->|"1. cdk deploy"| AWS
    GHA -->|"2. Upload build ctx & trigger"| CBBake
    CBBake <-->|"Pull base / Push images"| GHCR
    CBBake -. "Read GHCR cred" .-> SM

    CLI -->|"Run / Stop Task"| ECS
    ECS -. "Pull image" .-> GHCR
    ECS -. "Inject GH_TOKEN &\nGHCR pull cred" .-> SM
    ECS -. "Assume" .-> Role
    Role -. "SigV4 InvokeModel" .-> Bedrock
    ECS -->|"cb-docker-build:\nzip & upload source"| S3
    ECS -->|"Start build & stream logs"| CBDocker
    CBDocker -->|"Fetch source"| S3
    ECS --> CW
    AlertFn -. "DescribeTasks" .-> ECS
    ECS <-->|"Outbound HTTPS / WSS"| Relay
    VSC <-->|"HTTPS / WSS"| Relay
    ECS <-->|"Outbound HTTPS (gh / git)"| Repo
```

---

## 2. Idle Cost Profile

To honor the near-$0 idle cost requirement, every AWS resource is chosen to scale to zero when no developer is actively running a sandbox:

| AWS Resource | Configuration | Idle Monthly Cost | Active Usage Cost |
| :--- | :--- | :--- | :--- |
| **VPC & Public Subnets** | Public subnets only, `natGateways: 0`, no VPC Endpoints | **$0.00** | Public IPv4 ~$0.005/hr while running |
| **ECS Fargate Tasks** | Scale-to-zero (`ecs:RunTask`), ephemeral storage only (no EFS) | **$0.00** | Per vCPU/RAM second while running |
| **Container Registry** | GitHub Container Registry (`ghcr.io`), **no ECR** | **$0.00** | Included in GitHub plan |
| **S3 Staging Bucket** | Lifecycle rule deletes objects after 1 day | **~$0.00** | Negligible pennies during builds |
| **AWS CodeBuild** | On-demand compute, billed per build minute | **$0.00** | Per build minute only |
| **CloudWatch Logs** | 7-day log retention | **~$0.00** | Free tier / pennies |
| **Long-Running Task Alert** | EventBridge (30m) + tiny Lambda + SNS Email | **$0.00** | Within always-free Lambda & SNS email tiers |
| **AWS Secrets Manager** | 1 unified JSON secret (`username` + `password`) | **$0.40** | $0.40/mo fixed |
| **GitHub Actions** | Dedicated scoped AWS IAM user (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in GH Secrets) | **$0.00** | Included in GitHub Actions quota |
| **Total Baseline (Idle)** | | **~$0.40 / month** | Pay-per-use only |

---

## 3. Target Repository Structure

```text
opencode-aws-sandbox/
├── SPEC.md                                  # This specification
├── package.json                             # Root workspace scripts & CDK dependencies
├── tsconfig.json
├── cdk.json
├── .github/
│   └── workflows/
│       ├── deploy-infra.yml                 # GitHub Actions: CDK diff & deploy using AWS Secrets
│       └── bake-images.yml                  # GitHub Actions: Upload context & run CodeBuild batch -> GHCR
├── config/
│   └── sandbox.config.ts                    # Central typed config (region, arch, GHCR owner, workflows)
├── infra/
│   ├── bin/
│   │   └── app.ts                           # CDK app entrypoint
│   └── lib/
│       ├── stacks/
│       │   ├── foundation-stack.ts          # Public VPC, 0-ingress SG, Secrets Manager, S3 staging, Logs
│       │   ├── codebuild-stack.ts           # CodeBuild Image Baker (Batch) + CodeBuild Docker Workflow project
│       │   └── sandbox-stack.ts             # ECS Cluster, IAM Roles, Workflow Task Definitions, SNS Alerts, Budgets
│       ├── constructs/
│       │   ├── workflow-task-def.ts         # Reusable construct creating a stateless Fargate TaskDefinition per workflow
│       │   ├── bedrock-policy.ts            # Least-privilege Bedrock IAM policy builder
│       │   └── long-running-alert.ts        # EventBridge + Lambda + SNS email alert for tasks running > 6h
│       └── lambdas/
│           └── long-running-task-alert.ts   # Checks ECS RUNNING tasks age & publishes SNS email notification
├── images/
│   ├── base/
│   │   ├── Dockerfile                       # Base image: dev tools, VS Code CLI, OpenCode, watchdog, cb-docker-build, context
│   │   ├── entrypoint.sh                    # Configures gh/git, wires OpenCode context, launches watchdog & code tunnel
│   │   ├── agent-aliases.sh                 # Runs claude and agy without permission prompts in interactive shells
│   │   ├── opencode.json                    # Global OpenCode config (Bedrock + baked instructions paths)
│   │   ├── watchdog.conf                    # Baked declarative idle watchdog rules (30m timeout, watched processes, CPU floor)
│   │   └── scripts/
│   │       ├── cb-docker-build.sh           # Ready script: ships container source to S3 & runs CodeBuild Docker workflow
│   │       ├── idle-watchdog.sh             # Background watchdog: monitors activity rules & exits container cleanly when idle
│   │       └── keepalive.sh                 # Helper CLI (`keepalive 2h`) to temporarily pause idle auto-shutdown
│   └── workflows/
│       └── wails3/
│           ├── Dockerfile                   # Extends ghcr.io/<owner>/opencode-base with Go + Wails v3 + GTK4/WebKitGTK
│           ├── watchdog.d/
│           │   └── wails3.conf              # Optional workflow-specific watched process patterns (e.g., wails3, go)
│           └── context/
│               └── wails3-guidelines.md     # Workflow-specific context loaded by OpenCode
├── context/                                 # Shared Ways of Working Markdown files baked into base image
│   ├── AGENTS.md                            # Primary global OpenCode agent instructions
│   ├── ways-of-working.md                   # Engineering standards, ephemeral Git checkpointing, PR conventions
│   ├── idle-shutdown.md                     # Rules for 30m idle watchdog, dirty-tree safety, and keepalive usage
│   ├── github-auth.md                       # Instructions for gh CLI using AWS Secrets Manager token
│   ├── docker-workflows.md                  # Instructions for running Docker builds via cb-docker-build (S3 + CodeBuild)
│   └── bedrock-usage.md                     # Model selection, Bedrock rules & cost-awareness guidelines
└── scripts/
    ├── create-gha-iam-user.sh               # Bootstrap CLI: creates scoped AWS IAM user for GitHub Actions & prints keys
    ├── start-sandbox.sh                     # Local CLI: launches ephemeral Fargate task & streams tunnel device login
    └── stop-sandbox.sh                      # Local CLI: stops active Fargate task(s)
```

---

## 4. Container Image Architecture

### 4.1 Base Image (`ghcr.io/<owner>/opencode-base`)

The base image provides a stateless, non-root Linux development environment tailored for OpenCode and VS Code Remote Tunnels.

#### Base OS & User Model
- **Base OS**: `ubuntu:24.04` (Ubuntu Noble LTS) for modern `libgtk-4-dev` / `libwebkitgtk-6.0-dev` support (Wails v3) and VS Code Server GLIBC compatibility.
- **Target Architecture**: Configurable (`linux/amd64` default, optional `linux/arm64`).
- **Non-Root User**: `dev` (UID `1000`, GID `1000`), home directory `/home/dev`, working directory `/workspace` (owned by `dev:dev`, backed by Fargate ephemeral storage).

#### Pre-Installed Tools (Base Layer)
| Tool | Installation Method | Purpose |
| :--- | :--- | :--- |
| `git` + `openssh-client` + `ca-certificates` | APT | Source control & HTTPS/SSH git operations |
| GitHub CLI (`gh`) | Official GitHub APT repository | Repo cloning, PRs, issues, `gh auth setup-git` using `GH_TOKEN` |
| AWS CLI v2 (`aws`) | Official AWS CLI v2 installer zip | S3 upload & CodeBuild invocation (`cb-docker-build`), AWS inspection |
| VS Code CLI (`code`) | Official Microsoft CLI tarball (`cli-linux-x64` / `cli-linux-arm64`) into `/usr/local/bin/code` | Headless `code tunnel` server |
| OpenCode CLI (`opencode`) | Official OpenCode installer (`https://opencode.ai/v2/install`) or pinned binary into `/usr/local/bin/opencode` | Primary LLM coding agent |
| Claude Code CLI (`claude`) | Pinned, checksum-verified binary in `/usr/local/bin/claude` | Coding agent on the user's own Claude subscription |
| Antigravity CLI (`agy`) | Pinned, checksum-verified GitHub release in `/usr/local/bin/agy` | Coding agent on the user's own Google subscription |
| `cb-docker-build` | Baked into `/usr/local/bin/cb-docker-build` | Ready script to archive local source files, upload to S3 staging bucket, trigger CodeBuild Docker project, and stream build logs |
| `idle-watchdog` & `keepalive` | Baked into `/usr/local/bin/` + `/opt/opencode/watchdog.conf` | Rule-based 30-minute idle auto-shutdown monitor and manual keep-alive helper |
| Core CLI Utilities | APT (`curl`, `wget`, `jq`, `ripgrep`, `fd-find`, `zip`, `unzip`, `tar`, `tmux`, `less`, `vim`, `tree`, `gnupg`, `procps`) | Terminal productivity, OpenCode search tools, archive creation, process/CPU inspection |

#### Stateless Startup Behavior (`entrypoint.sh`)
Because there is no EFS, every container starts cleanly from the image:
1. **GitHub Auth Bootstrap**:
   - Checks `GH_TOKEN` (injected from AWS Secrets Manager by ECS).
   - If `GH_TOKEN` is unset or equals the CDK placeholder (`PLACEHOLDER_REPLACE_ME`), logs a clear warning instructing the user to update the AWS Secrets Manager secret without crashing the container.
   - If a valid `GH_TOKEN` is present, stores it with `gh auth login --with-token`, removes it from the environment so `refresh-github-token` can later replace it from Secrets Manager, and runs `gh auth setup-git` so `git clone`, `git push`, and `gh` commands authenticate non-interactively.
   - Configures `git config --global user.name` and `user.email` if optional env vars (`GIT_USER_NAME`, `GIT_USER_EMAIL`) are set (or derives defaults from `gh api user`).
2. **OpenCode Context Wiring**:
   - Ensures `/home/dev/.config/opencode/AGENTS.md` and `/home/dev/.config/opencode/opencode.json` point directly to the baked Markdown context directories under `/opt/opencode/context/`.
3. **VS Code Remote Tunnel & Idle Watchdog Launch**:
   - Starts `code tunnel --accept-server-license-terms --name "${TUNNEL_NAME}"` and records its PID.
   - Starts `/usr/local/bin/idle-watchdog "${TUNNEL_PID}"` in the background using the baked rules from `/opt/opencode/watchdog.conf` (plus any workflow overrides in `/opt/opencode/watchdog.d/*.conf` and runtime env vars).
   - Traps `SIGTERM` / `SIGINT` to terminate both processes cleanly and exits `0` when either the tunnel exits cleanly or the watchdog triggers idle shutdown (causing Fargate to stop the task immediately).
   - **Device Code Login**: Standard GitHub PATs cannot be passed directly to `code tunnel user login --access-token` (VS Code Remote Tunnels requires a VS Code OAuth device grant). Because the container is stateless, each freshly launched session prints a short Device Code prompt (`https://github.com/login/device` + 8-char code) to CloudWatch Logs, which `scripts/start-sandbox.sh` streams directly to the developer's local terminal (~5 seconds to authorize once per session).

---

### 4.2 Workflow-Specific Child Images

Workflow images extend the base image stored in GHCR via a parameterized `BASE_IMAGE` build argument:

```dockerfile
ARG BASE_IMAGE=ghcr.io/<owner>/opencode-base:latest
FROM ${BASE_IMAGE}
```

#### Reference Workflow: `wails3` (`ghcr.io/<owner>/opencode-wails3`)
Extends `opencode-base` with Go and Wails v3 tooling:
- **Linux GUI/WebKit Build Dependencies**: `build-essential`, `pkg-config`, `libgtk-4-dev`, `libwebkitgtk-6.0-dev`.
- **Go Toolchain**: Go `1.26+` (pinned version installed to `/usr/local/go`, with `GOPATH=/home/dev/go` and `PATH=/usr/local/go/bin:/home/dev/go/bin:$PATH`).
- **Wails v3 CLI**: `go install github.com/wailsapp/wails/v3/cmd/wails3@<pinned-version>`, verified during build with `wails3 version`.
- **Frontend Toolchain**: Node.js LTS (Node 22) + `npm` / `pnpm` (Corepack) for Wails v3 frontend compilation.
- **Workflow Context**: Copies `images/workflows/wails3/context/*.md` into `/opt/opencode/context/workflow/`.

#### Extensibility Contract (Adding New Workflows)
1. Add `images/workflows/<name>/Dockerfile` starting with `ARG BASE_IMAGE` / `FROM ${BASE_IMAGE}`.
2. Optionally add `images/workflows/<name>/context/*.md` copied into `/opt/opencode/context/workflow/`.
3. Register `<name>` in `config/sandbox.config.ts` (CPU, RAM, ephemeral storage, Dockerfile path).
4. Push to `main` (or trigger GitHub Actions): `deploy-infra.yml` updates the CodeBuild batch spec & creates the new ECS Task Definition; `bake-images.yml` builds and pushes `ghcr.io/<owner>/opencode-<name>`.

---

### 4.3 Remote Docker Workflow Script (`cb-docker-build`)

Because AWS Fargate does not allow running a local Docker daemon, the base image includes a ready-to-use executable script at `/usr/local/bin/cb-docker-build`.

#### Environment Variables Injected by ECS
- `DOCKER_BUILD_S3_BUCKET`: Name of the CDK-provisioned S3 staging bucket.
- `DOCKER_BUILD_CODEBUILD_PROJECT`: Name of the CDK-provisioned CodeBuild Docker workflow project.
- `AWS_REGION`: AWS region for S3 and CodeBuild API calls.

#### Script Behavior & CLI Interface
```bash
cb-docker-build \
  --context . \
  --dockerfile Dockerfile \
  --tag ghcr.io/<owner>/<image>:<tag> \
  [--push] \
  [--build-arg KEY=VAL] \
  [--target <stage>]
```

Execution flow:
1. Validates input directory and `Dockerfile` exist.
2. Creates a compressed archive (`source.zip` or `source.tar.gz`) of the specified `--context` directory, excluding `.git/` (optional flag to include) and respecting `.dockerignore` where applicable.
3. Uploads the archive to `s3://${DOCKER_BUILD_S3_BUCKET}/docker-workflows/<timestamp>-<uuid>/source.zip` via `aws s3 cp`.
4. Calls `aws codebuild start-build` on `${DOCKER_BUILD_CODEBUILD_PROJECT}` with:
   - `sourceLocationOverride` pointing to the uploaded S3 key.
   - Environment variable overrides (`DOCKERFILE_PATH`, `IMAGE_TAG`, `PUSH_IMAGE`, `BUILD_ARGS`, `BUILD_TARGET`).
5. Polls build status and streams live CloudWatch Logs directly to stdout/stderr until completion.
6. Exits `0` on `SUCCEEDED` or non-zero on failure so OpenCode and shell scripts can reliably detect build pass/fail.
7. Objects uploaded to S3 are automatically expired after **1 day** by the S3 bucket lifecycle policy.

---

### 4.4 In-Container Idle Auto-Shutdown Watchdog

To prevent forgotten Fargate tasks from accruing compute charges without needing external AWS polling infrastructure ($0 extra cost), the base image bakes in a rule-driven watchdog (`/usr/local/bin/idle-watchdog`) configured by `/opt/opencode/watchdog.conf`.

#### Baked Configuration (`/opt/opencode/watchdog.conf`)
Workflow child images may drop additional rule fragments into `/opt/opencode/watchdog.d/*.conf` (e.g., adding stack-specific compiler/test process patterns). All numeric settings can also be overridden at task launch via environment variables:

```ini
# Core Timing Rules
IDLE_TIMEOUT_MINUTES=30           # Auto-shutdown after 30 min of inactivity (0 disables)
IDLE_STARTUP_GRACE_MINUTES=15     # Grace period after container boot for VS Code Device Login
IDLE_CHECK_INTERVAL_SECONDS=60    # Evaluation cadence
IDLE_WARN_BEFORE_MINUTES=5        # Broadcast warning to terminals & logs before stopping

# Activity Detection Rules (ANY active signal resets idle counter to 0)
CPU_ACTIVE_THRESHOLD_PERCENT=2.0  # Aggregate non-idle CPU % considered active work
PTY_IDLE_WINDOW_SECONDS=120       # Recent terminal I/O on /dev/pts/* counts as active
CHECK_VSCODE_EXTENSION_HOST=true  # Active VS Code Remote extensionHost counts as active
CHECK_ECS_EXEC_SESSION=true       # Active ssm-session-worker counts as active
WATCHED_PROCESS_REGEX="opencode|claude|agy|cb-docker-build|git|gh|go|wails3|node|npm|pnpm|make|cargo|pytest"
KEEPALIVE_FILE="/tmp/sandbox-keepalive-until"
```

#### Evaluation Rules & Shutdown Lifecycle
Every `IDLE_CHECK_INTERVAL_SECONDS` (after the startup grace period), `idle-watchdog` evaluates the configured rules:
1. **Keep-Alive Rule**: If `KEEPALIVE_FILE` exists and its Unix epoch timestamp is in the future (set via `keepalive 2h`), reset `idle_seconds=0`.
2. **Process Rule**: If any process matches `WATCHED_PROCESS_REGEX` (excluding the watchdog itself and idle VS Code bootstrap processes), reset `idle_seconds=0`.
3. **CPU Rule**: If container CPU usage exceeds `CPU_ACTIVE_THRESHOLD_PERCENT`, reset `idle_seconds=0` (protects arbitrary builds/scripts not listed in the regex).
4. **Session Rules**:
   - If `CHECK_VSCODE_EXTENSION_HOST=true` and a VS Code `extensionHost` process is running **or** any `/dev/pts/*` device has been written/read within `PTY_IDLE_WINDOW_SECONDS`, reset `idle_seconds=0`. (Closing VS Code or putting the laptop to sleep drops the tunnel and terminates `extensionHost`, allowing the 30-minute idle countdown to begin.)
   - If `CHECK_ECS_EXEC_SESSION=true` and `ssm-session-worker` is running, reset `idle_seconds=0`.
5. **Pre-Shutdown Warning**: When remaining time reaches `IDLE_WARN_BEFORE_MINUTES` (5 minutes left), log a warning to CloudWatch Logs and write a notice to any open `/dev/pts/*` terminals—including a quick check reporting whether any Git repositories under `/workspace` have uncommitted changes.
6. **Clean Termination**: When `idle_seconds >= IDLE_TIMEOUT_MINUTES * 60`, log the shutdown reason to CloudWatch Logs and send `SIGTERM` to the `code tunnel` process. `entrypoint.sh` catches the clean shutdown and exits with code `0`, causing ECS Fargate to immediately stop the task and halt billing.

---

## 5. Ways of Working Context & OpenCode Configuration

### 5.1 Global OpenCode Configuration (`/opt/opencode/default-opencode.json`)
Baked into the base image and copied/linked to `/home/dev/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "instructions": [
    "/opt/opencode/context/base/*.md",
    "/opt/opencode/context/workflow/*.md"
  ],
  "permissions": [
    { "action": "*", "resource": "*", "effect": "allow" }
  ],
  "providers": {
    "amazon-bedrock": {
      "settings": {
        "region": "{env:AWS_REGION}"
      }
    }
  }
}
```

The `permissions` rule removes OpenCode's remaining prompts. `/opt/opencode/agent-aliases.sh` does the same for `claude` and `agy` in interactive shells.

### 5.2 Required Baked Markdown Context Files (`context/`)
All files under `context/` are copied into `/opt/opencode/context/base/` during the base image build. Keep them concise and high-signal (< 6 KB total) to preserve LLM token budget.

| File | Required Content & Instructions |
| :--- | :--- |
| `AGENTS.md` | Core engineering persona, repo exploration rules, testing/verification expectations, and pointer to the specialized Markdown guides below. |
| `ways-of-working.md` | **Ephemeral Environment & Checkpoint Rule**: Explicitly informs OpenCode that this Fargate container has **no persistent storage during idle** and is destroyed when the session ends or auto-shuts down—all work must be cloned into `/workspace`, committed frequently at logical checkpoints to feature/WIP branches, and pushed to GitHub. Covers branching, PR style, and commit conventions. |
| `idle-shutdown.md` | **30-Minute Idle Watchdog Rules**: Explains that the container runs a baked-in idle watchdog (`/opt/opencode/watchdog.conf`, default 30-minute timeout) that terminates the Fargate task when no active processes, builds, CPU work, or VS Code sessions are detected. Instructs OpenCode to: (1) always commit and push finished or partial work before handing control back to the user, (2) verify `git status` is clean at the end of tasks so uncommitted work cannot be lost if the user steps away, (3) understand that active `opencode` / `cb-docker-build` / build runs automatically keep the container alive, and (4) inform the user of `keepalive <duration>` (e.g., `keepalive 2h`) if they explicitly want to keep an idle sandbox alive longer. |
| `github-auth.md` | **GitHub CLI & Secrets Manager Rules**: Explains that `gh` CLI and `git` are pre-configured via `GH_TOKEN` injected from AWS Secrets Manager (`<projectName>/github-credentials`). Instructs OpenCode on: (1) checking auth with `gh auth status`, (2) using `gh repo clone` / `gh pr create`, (3) what to tell the user if `GH_TOKEN` is still the unpopulated placeholder, and (4) **strict security rule**: never print, log, echo, or commit `GH_TOKEN` or secret values. |
| `docker-workflows.md` | **Remote Docker Builds via S3 + CodeBuild**: Explicitly informs OpenCode that local `docker` / `dockerd` is unavailable in Fargate. Instructs OpenCode to **always** use `/usr/local/bin/cb-docker-build` (documenting exact flags, `--context`, `--dockerfile`, `--tag`, `--push`) to bundle source files from the container to S3 and execute Docker builds/tests in the AWS CodeBuild project, including how to inspect build errors returned in output. |
| `bedrock-usage.md` | AWS Bedrock model guidance, cost awareness, and IAM boundary expectations (ECS Task Role only; never ask for static AWS access keys). |

---

## 6. AWS CDK Infrastructure Specification (TypeScript)

Infrastructure is authored in **TypeScript + AWS CDK v2**, split into three stacks.

### 6.1 Central Configuration (`config/sandbox.config.ts`)

```ts
export interface WorkflowConfig {
  name: string;                    // e.g., "base", "wails3"
  dockerfilePath: string;          // e.g., "images/workflows/wails3/Dockerfile"
  cpu: number;                     // Fargate CPU units (e.g., 2048, 4096)
  memoryLimitMiB: number;          // Fargate RAM MiB (e.g., 4096, 8192)
  ephemeralStorageGiB: number;     // Ephemeral task disk (21 - 50 GiB, $0 when idle)
  imageTag?: string;               // Default "latest"
}

export interface SandboxConfig {
  projectName: string;             // e.g., "opencode-sandbox"
  awsRegion: string;               // Compute & Bedrock region (e.g., "eu-north-1" / "us-east-1")
  bedrockRegion: string;           // Bedrock invocation region
  bedrockModelArns: string[];      // Scoped foundation-model & inference-profile ARNs
  cpuArchitecture: 'X86_64' | 'ARM64';
  githubOwner: string;             // GitHub user/org owning repo & ghcr.io namespace
  githubRepo: string;              // Repo name (for metadata & GHCR package linking)
  ghcrImagesPrivate: boolean;      // true = ECS uses Secrets Manager repositoryCredentials to pull
  idleTimeoutMinutes: number;      // Default 30 (passed to baked container watchdog; 0 disables)
  idleStartupGraceMinutes: number; // Default 15 (grace period for initial VS Code Device Login)
  alertEmail?: string;             // Email address subscribed to SNS alerts (requires 1-time confirmation)
  longRunningAlertHours: number;   // Default 6 (send SNS email if any task runs longer than this)
  longRunningCheckMinutes?: number;// Default 30 (EventBridge schedule cadence)
  autoShutdownCronUtc?: string;    // Optional nightly safety stop for forgotten tasks
  monthlyBudgetUsd?: number;       // Optional AWS Budgets alert
  workflows: WorkflowConfig[];
}
```

### 6.2 Stack 1: `FoundationStack`
Provisions near-$0 networking, secrets, staging storage, and logging:
- **Public-Only VPC ($0 idle)**:
  - 2 AZs, `subnetConfiguration: [{ name: 'Public', subnetType: SubnetType.PUBLIC }]`, `natGateways: 0`.
  - No VPC Interface Endpoints.
- **Sandbox Security Group**:
  - **All inbound traffic blocked** (0 ingress rules).
  - **All outbound traffic allowed** (`allowAllOutbound: true`) for VS Code Remote Tunnels, GitHub/GHCR, Bedrock, S3, and CodeBuild APIs.
- **AWS Secrets Manager Secret (Unified GitHub Credential)**:
  - Secret name: `<projectName>/github-credentials`.
  - Created by CDK with a safe JSON placeholder value:
    ```json
    {
      "username": "PLACEHOLDER_GITHUB_USERNAME",
      "password": "PLACEHOLDER_REPLACE_ME"
    }
    ```
  - **Post-Deploy User Step**: The user populates the real GitHub username and Personal Access Token (scoped to `repo` + `read:packages` + `write:packages` as needed) directly in AWS Secrets Manager via Console or AWS CLI (`aws secretsmanager put-secret-value`).
  - Why JSON with `username`/`password` keys?
    1. AWS ECS natively requires `username` and `password` JSON keys for `repositoryCredentials` when pulling private `ghcr.io` images.
    2. ECS container `secrets` extracts the `password` key directly into `GH_TOKEN` (`ecs.Secret.fromSecretsManager(secret, 'password')`) for `gh` CLI.
    3. CodeBuild reads the same secret to authenticate `docker login ghcr.io`.
    4. Keeps Secrets Manager cost strictly to **1 secret ($0.40/month)**.
- **S3 Build Staging Bucket**:
  - Encrypted (SSE-S3), `blockPublicAccess: BLOCK_ALL`, `enforceSSL: true`, `autoDeleteObjects: true` (dev-friendly).
  - **Lifecycle Rule**: Automatically expire all objects after **1 day** and abort incomplete multipart uploads after **1 day** (ensuring ~$0 idle storage cost).
  - Used for two prefixes:
    - `image-baker/`: Source bundles uploaded by GitHub Actions for baking sandbox images.
    - `docker-workflows/`: Source bundles uploaded by `cb-docker-build` from inside Fargate containers.
- **CloudWatch Log Groups**:
  - `/ecs/<projectName>/sandbox` (7-day retention).
  - `/codebuild/<projectName>/image-baker` (7-day retention).
  - `/codebuild/<projectName>/docker-workflows` (7-day retention).
- **Stack Outputs**: Exports the S3 staging bucket name and CodeBuild Image Baker project name (consumed by `bake-images.yml` via `cloudformation:DescribeStacks`).

*(Note: The dedicated AWS IAM user for GitHub Actions is provisioned out-of-band before the first pipeline run via `scripts/create-gha-iam-user.sh` — see Section 7.3 — so GitHub Actions can deploy CDK stacks from Day 0 without a chicken-and-egg dependency.)*

### 6.3 Stack 2: `CodeBuildStack`
Provisions the two AWS CodeBuild projects:

#### Project A: `ImageBakerProject` (Sandbox Base & Workflow Images -> GHCR)
- **Type**: AWS CodeBuild **Batch Build** (`build-graph` DAG), synthesized dynamically by CDK from `SandboxConfig.workflows`.
- **DAG Execution**:
  1. `build_base`: Downloads source from `s3://<staging-bucket>/image-baker/<run-id>/source.zip`, authenticates `docker login ghcr.io` using Secrets Manager `username`/`password`, builds `images/base/Dockerfile` (including `context/`), and pushes `ghcr.io/<owner>/opencode-base:<git-sha>` and `:latest`.
  2. `build_workflow_<name>` (for each workflow in `sandbox.config.ts`, e.g., `wails3`): Declares `depend-on: [build_base]`, runs **in parallel**, passes `--build-arg BASE_IMAGE=ghcr.io/<owner>/opencode-base:<git-sha>`, builds `images/workflows/<name>/Dockerfile`, and pushes `ghcr.io/<owner>/opencode-<name>:<git-sha>` and `:latest`.
- **Environment**: `privileged: true`, Linux image matching `cpuArchitecture` (`LINUX_BUILD_IMAGE` or `LINUX_ARM_BUILD_IMAGE`), `BUILD_GENERAL1_MEDIUM` (or `LARGE`), `DOCKER_BUILDKIT=1` with registry/local layer caching.
- **IAM Role**: Read `s3://<staging-bucket>/image-baker/*`, read `<projectName>/github-credentials` secret, write `/codebuild/<projectName>/image-baker` logs, and CodeBuild batch self-invocation permissions.

#### Project B: `DockerWorkflowProject` (In-Sandbox Container Builds)
- **Type**: Standard AWS CodeBuild Project triggered on demand by `/usr/local/bin/cb-docker-build` running inside the Fargate container.
- **Source**: S3 (`<staging-bucket>`), overridden per invocation with the specific `docker-workflows/<timestamp>-<uuid>/source.zip` key.
- **Buildspec Behavior**:
  1. Optionally logs into `ghcr.io` (reading Secrets Manager secret if `PUSH_IMAGE=true` or base images are private).
  2. Runs `docker build` using overridden `DOCKERFILE_PATH`, `BUILD_ARGS`, `BUILD_TARGET`, and `IMAGE_TAG`.
  3. Optionally pushes the built image (`PUSH_IMAGE=true`) or runs container smoke tests inside CodeBuild.
- **Environment**: `privileged: true`, matching `cpuArchitecture`, `BUILD_GENERAL1_MEDIUM`.
- **IAM Role**: Read `s3://<staging-bucket>/docker-workflows/*`, read `<projectName>/github-credentials` secret (only if GHCR push/pull is enabled), write `/codebuild/<projectName>/docker-workflows` logs.

### 6.4 Stack 3: `SandboxStack`
Provisions the stateless ECS Fargate runtime and cost guardrails:
- **ECS Cluster**: Fargate capacity provider (`FARGATE`, optional `FARGATE_SPOT`), `enableExecuteCommand: true` for optional ECS Exec debugging.
- **IAM Roles**:
  1. **Task Execution Role** (`executionRole`):
     - `secretsmanager:GetSecretValue` on `<projectName>/github-credentials` (needed both for GHCR `repositoryCredentials` and injecting `GH_TOKEN`).
     - Write logs to `/ecs/<projectName>/sandbox`.
  2. **Task Role** (`taskRole` — least-privilege):
     - **Bedrock**: `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`, `bedrock:ListFoundationModels`, `bedrock:GetInferenceProfile`, `bedrock:ListInferenceProfiles` scoped to `bedrockModelArns`.
     - **In-Sandbox Docker Workflows**:
       - `s3:PutObject` / `s3:GetObject` scoped strictly to `arn:aws:s3:::<staging-bucket>/docker-workflows/*`.
       - `codebuild:StartBuild`, `codebuild:BatchGetBuilds`, `codebuild:StopBuild` scoped strictly to `DockerWorkflowProject` ARN.
       - `logs:GetLogEvents` / `logs:FilterLogEvents` scoped strictly to `/codebuild/<projectName>/docker-workflows` (so `cb-docker-build` can stream live build logs back to the container terminal).
     - **ECS Exec**: `ssmmessages:CreateControlChannel`, `ssmmessages:CreateDataChannel`, `ssmmessages:OpenControlChannel`, `ssmmessages:OpenDataChannel`.
     - **Explicitly Excluded**: No IAM write permissions, no Secrets Manager write permissions, no access to `image-baker/*` or `ImageBakerProject`.
- **Stateless Workflow Task Definitions (`WorkflowTaskDef` Construct)**:
  - Generates one Fargate `TaskDefinition` per workflow (`<projectName>-base`, `<projectName>-wails3`, etc.).
  - Image URI: `ghcr.io/<githubOwner>/opencode-<workflowName>:<tag>`.
  - `repositoryCredentials`: Points to `<projectName>/github-credentials` when `ghcrImagesPrivate: true`.
  - Ephemeral storage: `ephemeralStorageGiB` (e.g., 30–50 GiB); **zero EFS volumes**.
  - Container Secrets: `GH_TOKEN` mapped from `<projectName>/github-credentials` JSON key `password`.
  - Container Env Vars: `AWS_REGION`, `AWS_DEFAULT_REGION`, `WORKFLOW_NAME`, `TUNNEL_NAME`, `DOCKER_BUILD_S3_BUCKET`, `DOCKER_BUILD_CODEBUILD_PROJECT`, `IDLE_TIMEOUT_MINUTES` (default `30`), `IDLE_STARTUP_GRACE_MINUTES` (default `15`).
- **Cost Safety Guardrails & Alerting**:
  - **Scale-to-Zero Execution**: Tasks are started solely via `ecs:RunTask` (`scripts/start-sandbox.sh`) and stopped via `ecs:StopTask` (`scripts/stop-sandbox.sh`).
  - **Primary Auto-Shutdown (In-Container Watchdog)**: Baked watchdog cleanly terminates idle containers after 30 minutes of inactivity at $0 extra AWS cost (overridable per launch via `start-sandbox.sh --idle-timeout <minutes>`).
  - **Long-Running Task SNS Email Alert (`LongRunningAlert` Construct, > 6 Hours)**:
    - **Amazon SNS Topic**: `<projectName>-alerts` with an `EmailSubscription` for `SandboxConfig.alertEmail` (AWS sends a one-time confirmation email after deployment).
    - **EventBridge Rule**: Runs every `longRunningCheckMinutes` (default `30` minutes — ~1,440 invocations/month, well within the always-free 1M/month Lambda tier).
    - **Checker Lambda (`long-running-task-alert.ts`)**: Node.js 22 / TypeScript (128 MB RAM, 15s timeout, 7-day log retention) with least-privilege IAM (`ecs:ListTasks`, `ecs:DescribeTasks` scoped to the sandbox ECS cluster, and `sns:Publish` scoped to `<projectName>-alerts` only). Keeps `sns:Publish` completely out of the container's ECS Task Role so alerting remains independent even if a container freezes or the user disables the watchdog.
    - **Alert Logic & Stateless Anti-Spam**: Inspects `startedAt` on all `RUNNING` tasks in the cluster. Whenever a task crosses `longRunningAlertHours` (default **6 hours**), publishes an email alert containing: Cluster name, Task ID/ARN, Workflow name (from task definition family), `startedAt` (UTC), elapsed runtime, and a ready-to-paste `aws ecs stop-task` command. To avoid email spam without requiring DynamoDB ($0 state), alerts are triggered on the first poll window crossing 6h (`6h <= elapsed < 6h + checkInterval`) and then repeated only every 6 hours (12h, 18h, ...) if still running.
  - **Optional Nightly Safety Net**: EventBridge Scheduler rule can optionally stop any task still running past midnight even if `IDLE_TIMEOUT_MINUTES=0` or `keepalive` was used.
  - **Optional AWS Budgets Alert**: Monthly email alert at 80% and 100% of `monthlyBudgetUsd` (can also target the same `alertEmail`).

---

## 7. GitHub Actions CI/CD Workflows & IAM User Bootstrap

Both infrastructure deployment and container image baking are automated via GitHub Actions authenticating with a dedicated AWS IAM user whose credentials are stored in **GitHub Actions Secrets**:
- `AWS_ACCESS_KEY_ID` (Secret)
- `AWS_SECRET_ACCESS_KEY` (Secret)
- `AWS_REGION` (Secret or Repository Variable)

### 7.1 Infrastructure Deployment (`.github/workflows/deploy-infra.yml`)
- **Triggers**:
  - Push to `main` touching `infra/**`, `config/**`, `package.json`, `cdk.json`.
  - Pull Request to `main` (runs `cdk synth` + `cdk diff` only, without deploying).
  - Manual `workflow_dispatch`.
- **Permissions**: `contents: read`.
- **Steps**:
  1. Checkout repository & setup Node.js LTS (`npm ci`).
  2. Configure AWS credentials via `aws-actions/configure-aws-credentials@v4` using `${{ secrets.AWS_ACCESS_KEY_ID }}`, `${{ secrets.AWS_SECRET_ACCESS_KEY }}`, and `${{ secrets.AWS_REGION }}`.
  3. On PR: run `npx cdk synth` and `npx cdk diff`.
  4. On `main` / manual dispatch: run `npx cdk deploy --all --require-approval never`.

### 7.2 Sandbox Image Baking (`.github/workflows/bake-images.yml`)
- **Triggers**:
  - Push to `main` touching `images/**`, `context/**`, `config/**`.
  - Manual `workflow_dispatch` (with optional input to specify tag or rebuild all).
- **Permissions**: `contents: read`.
- **Steps**:
  1. Checkout repository.
  2. Configure AWS credentials via `aws-actions/configure-aws-credentials@v4` using `${{ secrets.AWS_ACCESS_KEY_ID }}`, `${{ secrets.AWS_SECRET_ACCESS_KEY }}`, and `${{ secrets.AWS_REGION }}`.
  3. Resolve the S3 staging bucket name and `ImageBakerProject` name from CloudFormation stack outputs.
  4. Package `images/` and `context/` into `source.zip`.
  5. Upload `source.zip` to `s3://<staging-bucket>/image-baker/${{ github.sha }}/source.zip`.
  6. Trigger AWS CodeBuild Batch Build (`aws codebuild start-build-batch`) on `ImageBakerProject`, overriding `sourceLocationOverride` and `IMAGE_TAG=${{ github.sha }}`.
  7. Poll `aws codebuild batch-get-build-batches` until the DAG (`build_base` -> parallel workflow builds) completes; stream failure logs and fail the GitHub Actions job if any build node fails.

### 7.3 Bootstrap Script: GitHub Actions IAM User (`scripts/create-gha-iam-user.sh`)
A standalone, idempotent bash script executed locally once by an AWS administrator to provision the dedicated GitHub Actions IAM user and output its access keys for GitHub Secrets.

#### CLI Interface
```bash
./scripts/create-gha-iam-user.sh \
  [--user-name opencode-sandbox-gha-deployer] \
  [--project-name opencode-sandbox] \
  [--region eu-north-1]
```

#### Required Behavior
1. **Prerequisite Validation**: Verifies `aws` CLI and `jq` are installed and that the caller's active AWS identity (`aws sts get-caller-identity`) is valid; resolves `AWS_ACCOUNT_ID`.
2. **Create or Reuse IAM User**:
   - Checks `aws iam get-user --user-name "${USER_NAME}"`.
   - If not found, creates the user with `aws iam create-user` (tagged with `Project=${PROJECT_NAME}`, `Purpose=github-actions-ci`).
   - If found, reuses it idempotently so policy updates can be re-applied safely.
3. **Attach Least-Privilege Inline Policy**:
   - Applies an inline policy (`${PROJECT_NAME}-gha-ci-policy`) scoped strictly to what the two GitHub Actions workflows need:
     - `sts:AssumeRole` on `arn:aws:iam::${AWS_ACCOUNT_ID}:role/cdk-hnb659fds-*` (CDK v2 bootstrap deployment/lookup/file-publishing roles).
     - `cloudformation:DescribeStacks` on `arn:aws:cloudformation:${REGION}:${AWS_ACCOUNT_ID}:stack/${PROJECT_NAME}-*/*` (reading stack outputs in `bake-images.yml`).
     - `s3:PutObject`, `s3:GetObject`, `s3:ListBucket` scoped to the project's staging bucket (`image-baker/*` prefix).
     - `codebuild:StartBuildBatch`, `codebuild:BatchGetBuildBatches`, `codebuild:BatchGetBuilds`, and `logs:GetLogEvents` scoped to the project's `ImageBakerProject` and its CloudWatch log group.
   - Does **not** attach `AdministratorAccess` directly to the IAM user.
4. **Generate & Print Access Keys**:
   - Checks `aws iam list-access-keys --user-name "${USER_NAME}"`. If 2 keys already exist (AWS limit), exits with a clear error explaining how to delete an old key before re-running.
   - Runs `aws iam create-access-key --user-name "${USER_NAME}"`.
   - **Never writes secret keys to disk or files in the repository.**
   - Prints a clearly formatted block directly to stdout containing:
     - `AWS_ACCESS_KEY_ID`
     - `AWS_SECRET_ACCESS_KEY`
     - `AWS_REGION`
   - Includes brief instructions for adding those values under **GitHub Repo -> Settings -> Secrets and variables -> Actions -> New repository secret** (and reminds the user that `AWS_SECRET_ACCESS_KEY` is shown only once).

---

## 8. Operational Workflows

### 8.1 Day-0: One-Time Bootstrap
1. Configure `config/sandbox.config.ts` (AWS region, Bedrock models, `githubOwner`, `githubRepo`, `alertEmail`, workflows).
2. Bootstrap CDK once in the target AWS account/region (`npx cdk bootstrap`).
3. **Create GitHub Actions IAM User & Access Keys**: Run `./scripts/create-gha-iam-user.sh` locally with an admin AWS profile. Store the printed `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_REGION` in **GitHub Repository -> Settings -> Secrets and variables -> Actions**.
4. Run the `deploy-infra.yml` GitHub Action to deploy all three stacks (`FoundationStack`, `CodeBuildStack`, `SandboxStack`).
5. **Confirm SNS Email Subscription**: Click the one-time confirmation link sent by AWS SNS to `alertEmail` so 6-hour long-running task alerts can be delivered.
6. **Populate GitHub Secret**: Update the CDK-created Secrets Manager secret `<projectName>/github-credentials` with your real GitHub username and PAT:
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id opencode-sandbox/github-credentials \
     --secret-string '{"username":"<your-github-username>","password":"<your-github-pat>"}'
   ```
   *(Required PAT scopes: `repo`, `read:packages`, `write:packages`.)*
7. Run the `bake-images.yml` GitHub Action to bake `opencode-base` and `opencode-wails3` via CodeBuild and publish them to `ghcr.io/<owner>/...`.

### 8.2 Session Startup & Shutdown Shell Scripts

Because containers are stateless and recreated for each coding session, two local Bash scripts provide a single-command start/stop developer experience with **zero manual ARN or subnet lookup** (all resource IDs are auto-discovered from CloudFormation stack outputs).

#### Starting a Coding Session (`scripts/start-sandbox.sh`)
Run this command at the beginning of each coding session:

```bash
./scripts/start-sandbox.sh --workflow wails3 [--name dev-wails3] [--idle-timeout 30] [--region eu-north-1] [--profile default]
```

**Supported Flags**:
- `--workflow <name>` *(default: `base`)*: Selects the registered workflow task definition (e.g., `base`, `wails3`).
- `--name <tunnel-name>` *(default: `<projectName>-<workflow>`) *: Sets `TUNNEL_NAME` shown in VS Code Remote Tunnels.
- `--idle-timeout <minutes>` *(default: `30`)*: Overrides `IDLE_TIMEOUT_MINUTES` for this session (`0` disables auto-shutdown).
- `--list-workflows`: Lists available workflow task definitions deployed in the stack and exits.
- `--region <region>` / `--profile <aws-profile>`: Optional AWS CLI overrides.

**Required Script Behavior**:
1. **Prerequisite Check**: Validates `aws` CLI, `jq`, and active AWS credentials (`aws sts get-caller-identity`).
2. **Auto-Discovery via CloudFormation**: Queries stack outputs for ECS Cluster name, Public Subnet IDs, Sandbox Security Group ID, Workflow Task Definition ARN, and CloudWatch Log Group name.
3. **Duplicate Task Guard**: Checks `aws ecs list-tasks --desired-status RUNNING`. If a sandbox task is already running, prints its Task ID/workflow and asks whether to abort or proceed rather than accidentally launching duplicate billed containers.
4. **Launch Ephemeral Fargate Task**: Calls `aws ecs run-task` with `launchType: FARGATE`, `assignPublicIp: ENABLED`, `enableExecuteCommand: true`, and `TUNNEL_NAME` / `IDLE_TIMEOUT_MINUTES` environment overrides.
5. **Wait & Stream Login Prompt**:
   - Waits until the task reaches `RUNNING` (`aws ecs wait tasks-running`) and prints the Task ID + a ready-to-paste stop command (`./scripts/stop-sandbox.sh --task-id <id>`).
   - Automatically tails the task's CloudWatch log stream (`aws logs tail` / `get-log-events`) and highlights the **VS Code Remote Tunnel Device Code URL & 8-character code** as soon as it appears, plus the tunnel name to open in VS Code Desktop.

#### Ending a Coding Session (`scripts/stop-sandbox.sh`)
```bash
./scripts/stop-sandbox.sh [--task-id <id> | --all] [--region eu-north-1] [--profile default]
```
- Lists active `RUNNING` tasks in the sandbox cluster, stops the targeted task (or all sandbox tasks with `--all`, or the sole running task by default), and waits until `STOPPED` so compute and public IP billing halt immediately.

### 8.3 Day-1: Typical Coding Session Flow
1. **Run the Startup Script**:
   ```bash
   ./scripts/start-sandbox.sh --workflow wails3 --name dev-wails3
   ```
   - Launches a brand-new Fargate task in the public subnet (`assignPublicIp: ENABLED`, 0-ingress SG).
   - Waits for `RUNNING` and streams the CloudWatch log output showing the VS Code Tunnel Device Code URL & code.
2. **Connect VS Code**:
   - Complete the ~5-second device login in your local browser.
   - Connect via VS Code -> **Remote Explorer** -> **Tunnels** -> `dev-wails3` -> open `/workspace`.
3. **Develop with OpenCode + Bedrock**:
   - Clone any repo immediately (`gh repo clone <owner>/<repo>`) — `gh` and `git` are pre-authenticated via AWS Secrets Manager.
   - Run `opencode` — authenticated to Bedrock via the ECS Task Role and pre-loaded with all baked Ways of Working `.md` files.
   - If the task needs a Docker build/test, OpenCode (or you) runs `cb-docker-build --context . --dockerfile Dockerfile --tag ...`, which ships source to S3 and runs it in AWS CodeBuild.
4. **End Session (Zero Idle Cost)**:
   - Commit and push all changes to GitHub (`git push`).
   - Run `./scripts/stop-sandbox.sh` to terminate the Fargate task immediately—or if you simply close VS Code and walk away, the baked-in idle watchdog automatically stops the Fargate task cleanly after **30 minutes** of inactivity. Ephemeral disk and public IP are released immediately ($0 idle compute/storage).

---

## 9. Verification & Acceptance Criteria

### 9.1 Infrastructure, Cost & Security Checks
- [ ] `npx cdk synth` succeeds cleanly with zero TypeScript errors.
- [ ] VPC has public subnets only (`natGateways: 0`), zero VPC Endpoints, and **zero EFS / ECR resources**.
- [ ] `SandboxSecurityGroup` has **0 inbound rules** and allows outbound traffic.
- [ ] AWS Secrets Manager secret `<projectName>/github-credentials` is created by CDK with a placeholder value and never stores a real token in git/CDK state.
- [ ] S3 staging bucket has a 1-day expiration lifecycle rule, encryption enabled, and public access blocked.
- [ ] ECS Task Role has least-privilege permissions (Bedrock allowlisted ARNs + `docker-workflows/*` S3 prefix + `DockerWorkflowProject` only; zero admin/IAM/ECR/SNS permissions).
- [ ] `LongRunningAlert` creates SNS topic `<projectName>-alerts` with `alertEmail` subscription, EventBridge 30-minute schedule, and Lambda scoped solely to `ecs:ListTasks`/`DescribeTasks` on the sandbox cluster and `sns:Publish` on the alert topic.

### 9.2 CI/CD & Image Baking Checks
- [ ] `./scripts/create-gha-iam-user.sh` creates the dedicated IAM user with a scoped inline policy (no direct `AdministratorAccess`), generates an access key pair, prints `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_REGION` cleanly to stdout, and writes zero credential files to disk.
- [ ] `deploy-infra.yml` runs `cdk diff` on PRs and `cdk deploy` on `main` authenticating via `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` from GitHub Actions Secrets.
- [ ] `bake-images.yml` uploads build context to S3 and triggers `ImageBakerProject` batch DAG (`build_base` -> `build_workflow_wails3` in parallel).
- [ ] Built images (`opencode-base`, `opencode-wails3`) are pushed exclusively to `ghcr.io/<owner>/...` with immutable SHA and `latest` tags.

### 9.3 Runtime, Context & Tooling Checks
- [ ] Fargate task pulls private image from `ghcr.io` using `repositoryCredentials` and runs as non-root `dev` (UID `1000`).
- [ ] Base tools work on `PATH`: `git`, `gh`, `aws`, `opencode`, `code`, `cb-docker-build`.
- [ ] Wails3 image includes working `go` (1.26+), `wails3`, `node`, `pkg-config`, `gtk4`, and `webkitgtk-6.0`.
- [ ] `gh auth status` succeeds automatically once the Secrets Manager secret is populated (and warns cleanly without crashing if still placeholder).
- [ ] OpenCode automatically loads all baked `.md` files (`AGENTS.md`, `ways-of-working.md`, `idle-shutdown.md`, `github-auth.md`, `docker-workflows.md`, `bedrock-usage.md`, plus workflow-specific `.md` files).
- [ ] OpenCode invokes Amazon Bedrock via the ECS Task Role with zero static AWS keys in the environment.
- [ ] Running `cb-docker-build` inside the Fargate container archives source files, uploads to S3, triggers `DockerWorkflowProject`, streams logs back to the terminal, and returns the exact build exit status.
- [ ] Idle watchdog verification: launching a task with `IDLE_TIMEOUT_MINUTES=2` and `IDLE_STARTUP_GRACE_MINUTES=1` keeps the container alive while a watched process (e.g., `opencode` or CPU workload) or `keepalive` is active, and cleanly exits with code `0` (stopping the Fargate task) once idle past the timeout.
- [ ] Long-running SNS alert verification: unit tests confirm the Lambda publishes an SNS message with task details and stop command when a task's `startedAt` crosses the 6-hour threshold (and avoids duplicate alerts outside the 6h cadence window), and a manual test invocation delivers an email via the confirmed SNS subscription.
- [ ] `./scripts/start-sandbox.sh` auto-discovers cluster/network/task outputs from CloudFormation without manual ARN input, guards against accidental duplicate tasks, launches the selected workflow task, and streams the VS Code Remote Tunnel device login prompt directly in the terminal; `./scripts/stop-sandbox.sh` stops running task(s) and confirms `STOPPED` status.
- [ ] Starting a sandbox task connects via VS Code Remote Tunnels; stopping the task leaves zero running tasks and zero persistent EFS/EBS volumes.

---

## 10. Remaining Open Decisions to Confirm Before Implementation

| Decision | Recommended Default | Alternatives |
| :--- | :--- | :--- |
| **AWS Region & Bedrock Region** | Single region (e.g., `eu-north-1` or `us-east-1`) matching desired Bedrock model availability | Separate compute region and Bedrock inference region |
| **CPU Architecture** | `X86_64` (broadest compatibility for VS Code extensions & Wails/Go builds) | `ARM64` (AWS Graviton; ~20% cheaper Fargate compute) |
| **GHCR Visibility** | Private packages (`ghcrImagesPrivate: true`, authenticated via the single Secrets Manager secret) | Public packages (only safe if Ways of Working `.md` files contain no proprietary info) |
| **Bedrock Model Allowlist** | Scoped to specific Claude / Amazon Nova foundation models & cross-region inference profiles | Broader Bedrock model allowlist |
| **Nightly Safety Shutdown** | Enabled (e.g., stop forgotten tasks at midnight local time) | Manual stop only |
