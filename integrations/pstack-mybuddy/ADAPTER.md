# pstack in MyBuddy

pstack skills use Cursor names. In MyBuddy, read this file once per session, then map every Cursor name in a pstack skill with the tables below. Do not create or edit files under `~/.cursor/`.

`<pstack>` means the pack root that holds `skills/`, `docs/`, `agents/`, and `README.md`. Derive it from the `SKILL.md` path shown in MyBuddy's skill catalog: for `.../skills/<name>/SKILL.md`, `<pstack>` is two directories above the skill directory.

## Tools

| Cursor | MyBuddy |
| --- | --- |
| `Task` | `subagent` tool (single, parallel `tasks`, or sequential `chain`) — see Subagent fields |
| `AskQuestion` | `request_user_input` with one concrete question and options; if the UI tool is unavailable, ask in plain text |
| Open or copy into a todolist | MyBuddy has no todo tool. Keep a short checklist in your reply or task note and update it at each phase. |
| `Read` / `Write` / `Edit` | `read` / `write` / `edit` |
| `Bash` | `bash` |
| `Grep` / `Glob` | `grep` / `find`, or `bash` with `rg` |
| Run another pstack skill (`/name` or "the **name** skill") | `read <pstack>/skills/<name>/SKILL.md` and follow it. MyBuddy also accepts explicit `/skill:<name>` when the user attaches that skill. |
| `Skill` tool | Read the relevant sibling `SKILL.md` under `<pstack>/skills/<name>/SKILL.md`. |
| `update_state` / Cursor routine calls / `SendToUser` | No MyBuddy equivalent. Use `automation_exec` only when the user explicitly authorizes a local schedule; otherwise skip the Cursor automation step with one line. |

## Subagent fields

MyBuddy `subagent` accepts:

- single: `{ agent, task, model?, reasoning?, isolation?, cwd?, displayName?, timeout_ms? }`
- parallel: `{ tasks: [{ agent, task, ... }, ...] }`
- chain: `{ chain: [{ agent, task, ... }, ...] }` with `{previous}` substitution in later tasks

Map Cursor fields as follows:

| Cursor | MyBuddy |
| --- | --- |
| `subagent_type: generalPurpose` or `poteto-agent` | `agent: "worker"`, or `agent: "scout"` when the work must be read-only. The task's first line must be `Read <pstack>/skills/poteto-mode/worker.md before anything else.` and include the absolute `<pstack>/skills/poteto-mode/SKILL.md` path. |
| `subagent_type: comment-sicko` | `agent: "scout"` (read-only). Tell the child to read `<pstack>/agents/comment-sicko.md` and apply it to the scope/diff supplied in the task. It reports findings only; the parent applies nothing. |
| `readonly: true` | `agent: "scout"`. MyBuddy's scout has `read`, `ls`, `find`, `grep` and no shell; run shell reproduction in the parent and pass the output to the scout. |
| `readonly: false` | `agent: "worker"` |
| Several parallel `Task` calls | One `subagent({ tasks: [...] })` call. Keep write ownership disjoint. |
| Ordered or dependent `Task` steps | `subagent({ chain: [...] })` with `{previous}` where needed. |
| `environment: "cloud"` | `isolation: "worktree"` when the task workspace is a clean Git repository; otherwise omit it and use the shared workspace, saying so in the brief. |
| `environment: "local"` | Omit `isolation`. |
| `cloud_base_branch` | Tell the child to check out that branch before work. |
| `run_in_background: true` | Omit it; MyBuddy awaits the subagent result. Use `tasks` for parallel work; `subagent_list` and `subagent_steer` only operate on live children. |
| `resume` | MyBuddy cannot resume a finished child. Spawn a fresh `worker`/`scout` with the original goal, the prior report, and the changed file or branch paths. Use `subagent_steer` only for a currently running child. |
| `file_attachments` | Put absolute file paths in the task brief. |
| `cwd` | Omit for the current workspace; only a subdirectory inside the task workspace is accepted. |
| `displayName` | Supported as `displayName`. |
| `model: claude-...`, `gemini-...`, `grok-...` | Never pass Cursor model slugs to MyBuddy. See Models. |
| `inherit-parent` or `auto` | Omit `model`; MyBuddy inherits the parent/default model. |
| `reasoning` / effort | Omit by default. Pass `reasoning: { effort }` only when the target MyBuddy model explicitly supports that effort. |
| A child that spawns another child | MyBuddy children cannot delegate recursively. Keep that fan-out in the parent, or have the child return the missing briefs. |

## Models

Cursor slugs such as `claude-opus-5-5-xhigh-fast`, `claude-fable-5-2-high`, `gemini-4-neon-xhigh`, `grok-4`, and `gpt-5` are not MyBuddy model IDs. Never pass them to `subagent.model` and never write them into MyBuddy files.

MyBuddy resolves subagent models from `~/.mybuddy/models.json`, `~/.mybuddy/settings.json`, and `~/.mybuddy/subagent.json`.

If `~/.mybuddy/pstack-models.mybuddy.json` exists, read it. It maps pstack role labels to arrays of exact MyBuddy `provider/model` IDs that are actually available. Use the first usable model in the role's array; distribute distinct models across parallel panel children. If a role is missing, empty, or its models are unavailable, omit `model` and inherit the parent/default model. Never invent a model ID.

Role keys used by the file: `feature`, `refactoring`, `bug-fix`, `perf-issue`, `hillclimb`, `judgment`, `prose`, `swarm-workers`, `arena-runners`, `arena-cross-judge`, and `interrogate-reviewers`.

For panel roles, give different parallel children different exact `provider/model` values from the role array. For `arena cross-judge pool`, choose one usable model from the list; MyBuddy does not pass a candidate pool for a single judge.

Do not read or write `~/.cursor/rules/pstack-models.mdc`. MyBuddy has no always-applied `.mdc` rules.

## setup-pstack

Follow the skill's steps with these MyBuddy changes:

1. Detect models from MyBuddy: read `~/.mybuddy/models.json` and the enabled models in `~/.mybuddy/settings.json` (or a model list the session exposes). Never use Cursor slugs.
2. Ask for the reasoning budget as the skill describes.
3. Write `~/.mybuddy/pstack-models.mybuddy.json` instead of `~/.cursor/rules/pstack-models.mdc`, replacing the whole file so re-runs stay idempotent:

```json
{
  "version": 1,
  "budget": "large",
  "roles": {
    "feature": ["provider/model"],
    "refactoring": ["provider/model"],
    "bug-fix": ["provider/model"],
    "perf-issue": ["provider/model"],
    "hillclimb": ["provider/model"],
    "judgment": ["provider/model"],
    "prose": ["provider/model"],
    "swarm-workers": ["provider/model"],
    "arena-runners": ["provider/a", "provider/b"],
    "arena-cross-judge": ["provider/a"],
    "interrogate-reviewers": ["provider/a", "provider/b"]
  }
}
```

Only include exact `provider/model` IDs confirmed available in MyBuddy. Omit a role, or use an empty array, when it should inherit the parent/default model. Never write `~/.cursor/rules/` or any `.mdc` file.

## automate-me

Follow the authoring flow with these MyBuddy changes:

- Write the generated personal mode skill to `~/.mybuddy/plugins/skills/<handle>-mode/SKILL.md` (global) or `.pi/skills/<handle>-mode/SKILL.md` (project), not under `.cursor/skills/`. Use `skill_authoring_assess` and `skill_authoring_create` when available.
- Do not write `disable-model-invocation: true` in a MyBuddy-generated skill. MyBuddy cannot invoke disabled skills from the catalog or `/skill:`, so a disabled mode skill would never run. Omit the field or set it to `false`.
- Use the current conversation and workspace as the transcript evidence. If no git remote or publishing authorization exists, stop at the reviewed draft instead of trying to open a PR.

## show-me-your-work

Read `~/.mybuddy/models.json` (and the enabled models in `~/.mybuddy/settings.json`). Pick a reviewer model from a different vendor family than the working model, for example:
- working model `magpie/openkodo/deepseek-...` → reviewer `magpie/openkodo/claude-haiku-5-5` or another `claude-*` / `gpt-*` model listed there.

Spawn a fresh read-only `subagent` with the exact reviewer reference in `model`, for example `model: "magpie/openkodo/claude-haiku-5-5"`. Have it read the TSV trail and the conversation evidence and return flags. In the final Attention section, write `reviewed by <reviewer model>`. If only one vendor family is configured, run a fresh reviewer subagent on that model and write `reviewed by <model> (single-model fallback; no second vendor is configured)`. Never invent another vendor. The TSV format, evidence audit, and Attention flags still apply.

## Paths

| Cursor | MyBuddy |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | Global skills: `~/.mybuddy/plugins/skills/<id>/SKILL.md`; project skills: `.pi/skills/<id>/SKILL.md`. Use `skill_authoring_assess` / `skill_authoring_create` when available; otherwise write `SKILL.md` only when authorized. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | `<pstack>` pack root. MyBuddy does not need a Cursor plugin manifest. |
| `.cursor/rules/*.mdc`, always-applied rules | MyBuddy has no `.mdc` rules. Put project rules in `AGENTS.md`; model and role settings live in `~/.mybuddy/subagent.json` and `~/.mybuddy/pstack-models.mybuddy.json`. |
| `~/.cursor/projects/<slug>/agent-transcripts/` | MyBuddy does not expose Cursor transcript files. Use the current conversation/task record, workspace files, and available MyBuddy memory/library tools. If earlier history is unavailable, state that limitation and continue with available evidence. |
| `~/.cursor/agents`, `~/.cursor/plugins/.../agents` | `<pstack>/agents/` is reference text only. MyBuddy agents live in `~/.mybuddy/agents/` and `~/.mybuddy/plugins/agents/`. |

## Cursor-only features

When a step needs one of these, use the MyBuddy equivalent when the current task authorizes it, otherwise write one line `Skipped in MyBuddy: <step>. <reason>.` and continue. Do not stop, ask, or retry Cursor-only facilities.

| Cursor | MyBuddy |
| --- | --- |
| Cursor Automations, routines, `api2.cursor.sh` webhooks, routine wakes, `SendToUser` | Use `automation_exec` for an explicitly authorized local schedule; otherwise skip. Never call Cursor backends. |
| Bugbot | Treat as ordinary GitHub review comments/checks via `bash` + `gh`; skip if no Bot checks/comments exist. |
| Cursor cloud agents / cloud dashboards | Use `subagent` with `isolation: "worktree"` on a clean Git repo, or the shared workspace with a note. Skip Cursor cloud status/stop controls. |
| Built-in PR tool | Use `bash` + `gh pr create` / `gh pr view` only when the user authorized publishing. |
| `/loop` | Continue in the current turn, or use `automation_exec` when authorized; do not call a Cursor `/loop` command. |
| `/automate` | Use MyBuddy's `skill_authoring_assess` and `skill_authoring_create` (or a reviewed `SKILL.md` package under the MyBuddy skill directory) when authorized. |
| `cursor-team-kit` skills (`/deslop`, `control-ui`, `control-cli`, etc.) | Not bundled in this pstack pack. Use pstack's `unslop` / `no-prose` for prose work; skip a missing external skill with the one-line note. |
| Cursor bugbot/automation editor handoffs in `make-bot-ui` | `make-bot-ui` is not shipped in the MyBuddy pack because it requires Cursor Routines (`update_state`), `SendToUser secret-request`, and a Cursor webhook routine with no MyBuddy equivalent. If the user asks for it, report that it is unavailable in MyBuddy; do not invent a Cursor routine or fake a webhook. |

## Scripts and external tools

- `watch-pr` is an official Bun script under `poteto-mode/scripts/watch-pr`. If Bun is unavailable in the MyBuddy shell, use `gh pr view` / `gh pr checks` via `bash` for equivalent read-only status and say which path ran.
- `statechart` runs the bundled script with Node/Bun. TLA+ and Lean live checks also require `TLA2TOOLS`/Java or Lean; if those tools are absent, run only the supported local checks and report the skipped external verifier rather than claiming a proof.
- `show-me-your-work/scripts/log.sh` and `poteto-mode/scripts/worktree-audit.sh` run with `bash` as written.
