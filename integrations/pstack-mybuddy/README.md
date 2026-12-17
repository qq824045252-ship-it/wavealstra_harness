# pstack MyBuddy harness

MyBuddy ships the official `cursor/plugins/pstack` pack as pure skills under
[`builtin-skills/pstack/`](../../builtin-skills/pstack/). `AgentService` mounts
`builtin-skills/pstack/skills` alongside the built-in `mybuddy` guide, so the 59 shipped
official skills (35 commands + 24 principles) are available without a Tag or Cursor runtime.
`make-bot-ui` is intentionally excluded because it depends on Cursor Routines/webhooks that MyBuddy does not provide.

- Official source: `https://github.com/cursor/plugins/tree/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack`
- pstack version: `0.15.51` (MIT, Lauren Tan)
- Adapter source: [`ADAPTER.md`](./ADAPTER.md) → copied to `builtin-skills/pstack/docs/harness/mybuddy.md`
- Cursor-term coverage list: [`cursor-terms.json`](./cursor-terms.json)

## What the adapter changes

- Maps Cursor tool and subagent names to MyBuddy: `Task` → `subagent`,
  `AskQuestion` → `request_user_input`, `poteto-agent` → `worker`,
  `comment-sicko` → `scout`, `readonly: true` → `scout`, `environment: "cloud"` →
  `isolation: "worktree"`, and Cursor model slugs → MyBuddy `provider/model` or omit.
- Maps Cursor paths to MyBuddy: `.cursor/skills` → `~/.mybuddy/plugins/skills` / `.pi/skills`,
  `pstack-models.mdc` → `~/.mybuddy/pstack-models.mybuddy.json`, Cursor transcripts/rules →
  MyBuddy equivalents or explicit skips.
- Documents Cursor-only features (Automations, Bugbot, cloud agents, built-in PR tool,
  `cursor-team-kit`) and the MyBuddy fallback or skip line.
- Inserts a pointer to `../../docs/harness/mybuddy.md` after the H1 of every skill that
  uses Cursor names (16 skills currently).
- Removes `disable-model-invocation: true` from the 58 shipped SKILL.md files because MyBuddy
  has no manual-only slash mode; all skills load as ordinary model-invocable skills.
- Omits `skills/statechart/scripts/test` test corpus, `node_modules`, and the dormant
  Cursor `automations/benny` pack from the runtime tree. Official runtime scripts remain
  byte-identical.

## Regenerate

From a checkout of `cursor/plugins` at the pinned commit:

```bash
node scripts/generate-pstack-mybuddy-harness.mjs \
  --source /path/to/cursor-plugins/pstack \
  --commit 21fd23b108e61ccfbc99f48a07a3168dbec8e052
```

Then verify:

```bash
pnpm test:pstack-mybuddy-harness
```

The generated tree is included in `package.json#extraResources` and checked by
`scripts/verify-packaged-app.cjs`.
