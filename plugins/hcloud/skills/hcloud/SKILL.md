---
name: hcloud
description: >-
  Use Huawei Cloud KooCLI (`hcloud`) to query, configure, and manage 200+ Huawei Cloud services
  (ECS, VPC, EVS, CCE, RDS, OBS, IAM, LTS, Workspace, CodeArts, etc.). Triggers when the user asks
  to inspect or operate Huawei Cloud resources, run `hcloud` commands, check profiles/auth, or
  automate Huawei Cloud APIs from the command line.
---

# Huawei Cloud KooCLI (`hcloud`)

`hcloud` (Huawei Cloud KooCLI) maps directly to Huawei Cloud API Explorer services using the pattern:

```bash
hcloud <Service> <Operation> [--cli-region=<region>] [--param=value ...]
```

## 1. Pre-flight Check (Always Run First)

Verify the CLI and active profile before calling cloud APIs:

```bash
hcloud version
hcloud configure list
```

- If `hcloud` prompts for a first-time license agreement in non-interactive shells, confirm once via stdin (`yes | hcloud version` on Unix or `'yes' | hcloud version` in PowerShell).
- If no profile is configured, guide the user to authenticate (never invent credentials):
  - **AK/SK (standard)**:
    ```bash
    hcloud configure set --cli-mode=AKSK --cli-region=cn-north-4 --cli-access-key=<AK> --cli-secret-key=<SK>
    ```
  - **Temporary STS credentials**: add `--cli-security-token=<TOKEN>` (and `--cli-project-id=<PROJECT_ID>` if required).
  - **SSO / IAM Identity Center**: `hcloud configure init --cli-mode=sso` or `hcloud sso login`.
  - **Agency / Delegation**: `hcloud configure set --cli-mode=agency ...`.
  - **Multiple accounts**: switch cleanly with `--cli-profile=<name>`.

## 2. Discover Exact Service & Operation Names On-Demand

Do not guess operation names or parameter spellings across 200+ services — query KooCLI's built-in metadata first:

```bash
hcloud <Service> --help
hcloud <Service> <Operation> --help
```

Useful global flags supported across services:
- `--cli-region=<region>`: target region (e.g. `cn-north-4`, `cn-south-1`, `cn-east-3`, `ap-southeast-3`).
- `--cli-profile=<name>`: select a named configuration profile.
- `--cli-output=json` / `table` / `tsv`: control output format (`json` is best for programmatic parsing).
- `--cli-query="<jmespath>"`: filter JSON output directly.
- `--cli-dryrun`: preview the resolved HTTP request without sending it (great before mutations).
- `--cli-endpoint=<host>`: override endpoint for private/custom regions.
- `--cli-offline=true`: use cached local API metadata in air-gapped networks.

## 3. Common Read-Only Quick Commands

```bash
# ECS instances
hcloud ECS ListServersDetails --cli-region=cn-north-4 --limit=50 --cli-output=json
hcloud ECS ShowServer --cli-region=cn-north-4 --server_id=<id>

# VPCs & Subnets
hcloud VPC ListVpcs --cli-region=cn-north-4 --cli-output=json
hcloud VPC ListSubnets --cli-region=cn-north-4 --cli-output=json

# CCE clusters
hcloud CCE ListClusters --cli-region=cn-north-4 --cli-output=json

# RDS instances
hcloud RDS ListInstances --cli-region=cn-north-4 --cli-output=json

# LTS log groups
hcloud LTS ListLogGroups --cli-region=cn-north-4 --cli-output=json

# CodeArts projects (projectman)
hcloud projectman ListProjectsV4 --cli-region=cn-north-4 --offset=0 --limit=20 --cli-output=json

# IAM projects (find project_id for a region)
hcloud IAM KeystoneListProjects --cli-output=json
```

## 4. Safety & Secret Hygiene

1. **Read before write**: Inspect current resource state (`Show*` / `List*`) before modifying anything.
2. **Confirm mutating or destructive operations**: Deleting, stopping, rebooting, resizing, or changing security groups/IAM policies can cause downtime or billing impact. Preview with `--cli-dryrun` and ask the user for explicit confirmation before executing.
3. **Never leak secrets**: Never print `secret_key`, `security_token`, or raw `~/.hcloud/config.json` credentials into chat replies or logs.
4. **Windows quoting**: In PowerShell, quote JSON arguments carefully or pass `--cli-json-input=file://payload.json` for complex request bodies.
