---
name: mantle
description: Create, continue, upgrade, test, speed up or deploy a Mantle application (@aotter/mantle manifests, SQL Views and Procedures, MCP, REST, Admin, mantle generate). Every contract comes from the installed version's `mantle help`.
metadata:
  source: "@aotter/mantle"
  sourcePath: skills/mantle/SKILL.md
---

# Mantle

Use the SDK version the project or host pins. Keep the existing app, identity and resources intact.
Start with `mantle help` from the project, or `pnpm dlx @aotter/mantle@<exact-version> help` before installation.
Without a shell, use the host's matching SDK reference, examples and validation tools.

1. **Choose the workflow.** For a new standalone Workers + D1 app, follow `mantle help quickstart-worker`.
   Once the plan is agreed, write `manifests/*.yaml` before running `mantle init .` once.
   In an existing or host-managed project, skip init and use its editing and generation workflow.
2. **Find a pattern.** Use the SDK's Examples index and read the relevant manifest. Take only the parts the
   host supports. Check the matching reference for details. For limits, see `mantle help core-boundary`.
3. **Verify the change.** Follow `mantle help agent-workflow-acceptance` and `mantle help performance`,
   including SDK-only changes. Exercise each affected role and surface. Report results and any unverified
   steps, distinguishing a preview from a deployed service.
4. **Keep deployment explicit.** Deploy, publish or delete remote data only when the user requests that action.
   For self-hosting, see `mantle help deploy-and-operate`. Keep secrets out of chat.
