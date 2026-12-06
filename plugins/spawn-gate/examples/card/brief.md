---
{
  "version": 1,
  "title": "{card} {role} · {Tier} {effort}: {task}",
  "roleFile": "docs/roles/{role}.md",
  "parentNotifications": "stuck",
  "roles": {
    "*": { "aboveTiers": ["deep"] },
    "lead": { "aboveTiers": [] },
    "reviewer": { "worktree": true, "tiers": ["standard:medium", "deep:high"], "requiredSections": ["## Done when"], "grants": "You may record your review on {card}." }
  },
  "providers": {
    "local-models": { "roles": ["executor"], "permissionMode": "full" }
  },
  "taskRoles": [
    { "pattern": "\\breview\\b.*\\bPR\\s*#?\\d+", "role": "reviewer" }
  ],
  "quotaLimits": { "claude-code": 95 }
}
---
example-spawn v1 card={card} role={role} tier={tier} effort={effort} parent={parent}

You are the {role} for Work Board card {card}. Read the whole card first: bb work-board show {card}.

Read your role file: {roleFile}

## Role grants
{roleGrants}

## Tier
{tier} is above the default tier for a {role}: {reason}

## Dependencies
{dependencies}

## Consumers of this change
{consumers}

## Boundary
{boundary}

## Task
{task}

## Fixed
Report to {parent} with bb thread tell {parent} when you are done or blocked. Process documents live in {processRoot}.
