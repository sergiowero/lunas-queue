# Multi-repo projects: repositories per project, worktrees per task and repository

- Status: accepted
- Date: 2026-12-04
- Code: `packages/schemas/src/project.ts`, `packages/schemas/src/task.ts`, `packages/domain/src/worktrees.ts`, `packages/domain/src/pull-requests.ts`, `packages/db/src/projects.ts`, `packages/db/src/task-repositories.ts`, `packages/db/drizzle/0023_multi_repo.sql`, `packages/server/src/worktrees/`, `packages/server/src/mcp/`, `packages/server/src/delivery/`, `packages/server/src/hooks/`, `packages/server/src/evidence/`

## Context

Until now one project was one repository and one task had one worktree, one branch and one PR. Teams that split a product into many services (10+ repositories) need a task to change several of them at once: a field added in an API, its client in the front end and its consumer in a billing service. Creating one LunasQ project per repository breaks that change into unrelated tasks with no shared spec, verification or traceability.

## Decision

### Model

- **Project.** A project holds an ordered list of **repositories** (at least 1, at most 50). Each repository has an id, a `slug` (`^[a-z0-9][a-z0-9._-]{0,63}$`, unique in the project; it names its folder), a `provider` (`github` for now), a `remote` (`owner/name`), a base branch, a local path (unique across all projects), and an optional test command and bootstrap. These fields move from `projects` to the `project_repositories` table. The herdr workspace id is stored per repository. Name, agent profiles, limits, icon and color stay on the project.
- **API.** `ProjectCreate` and `ProjectUpdate` take `repositories`. In an update the array **replaces the set**: a repository whose id repeats keeps its identity, a repository without an id is new, and a missing one is removed. Removing one that a task works in, or changing a slug while any task of the project is not completed or cancelled (specs, gate events and task folders name repositories by slug), answers 409 `repository_in_use`. An id the project does not have answers 400 `repository_not_found`.
- **Task.** `task_repositories` holds one row per repository the task works in: worktree path, PR URL and PR state. `tasks.branch` stays a task-level column: **the same branch in every repository** (`lunasq/<taskId>`). `tasks.pr_state` stays as the **aggregate**: `merged` when every PR is merged, `closed` when any is closed without a merge, `open` otherwise, and null without PRs (`aggregatePrState`). It is recomputed on every PR write. The scheduler and the dependencies keep reading the aggregate, so a dependent task is released only when every PR of its dependency is merged. The merged aggregate only counts once the dependency is `completed` (or `cancelled` afterwards): a delivery that stopped halfway can have every recorded PR merged while another repository has none yet.
- **Migration 0023.** Each existing project becomes a project with one repository, whose id is the project's id and whose slug is the lowercased name of the remote. Each task with a worktree or a PR gets its `task_repositories` row. Then the old columns are dropped.

### Which repositories a task works in

- **The spec declares them.** The refinement handoff carries `body.repositories` (slugs). It is required when the project has more than one repository (`submit_spec` answers `spec_mismatch` without it or with a slug that is not the project's). With one repository it can be omitted. `taskRepositoryIds` (domain) decides each phase's repositories:
  - **refine:** the worktree of the only repository in a single-repo project (as before). In a multi-repo project, no worktrees: the refiner reads the repositories' local checkouts.
  - **implement, verify, deliver:** the repositories of the approved spec, plus the ones the task already has. A spec without a list (approved while the project had one repository) means all of them only for a task that has none yet, so adding a repository to the project does not enlarge the tasks in flight.
- **`add_repository`.** If implementation finds that it needs another repository, the new MCP tool `add_repository({ slug, reason })` (implement phase only) creates that repository's worktree, links it and records `task.repository_added` with the reason, once. It answers `repository_not_found` or `worktree_failed`.

### The task's directory

- Each task has a directory `<lunasq dir>/tasks/<taskId>/` with one **symlink per repository** named by its slug. It points to the task's worktree of that repository or, in a multi-repo refinement, to the repository's local checkout. It is the **cwd of every agent** of the task, and its herdr workspace (`<project> #N · task`) is created on it. `syncLinks` rebuilds links that point elsewhere and removes the ones that no longer apply. It never touches something that is not a symlink.
- The worktrees themselves are still created by herdr in each repository's own workspace (label `<project>` with one repository, `<project> · <slug>` with several), with the per-repository fetch from `origin/<base>`, bootstrap and locks of ADR 0012. Transcripts are filed under the task directory, because that is the agent's cwd.
- `remove` goes through **every repository of the project**, not only the recorded ones: a worktree whose bootstrap failed has no row yet and must also go. It then closes the task's workspace and deletes its directory. Orphan detection runs per repository.

### Checks per repository

- `get_task_context` gives `task.workspacePath`, `task.repositories` (`slug`, `path`, PR) and `project.repositories` (slug, provider, remote, base branch, test command).
- `submit_for_verification`:
  - The worktrees must be clean; a dirty file is reported as `<slug>/<path>`.
  - Every handoff commit must be in at least one repository's branch.
  - The `after_implementation` and `before_verification` hooks run.
  - `docs_only_diff` looks at the union of the changed files.
  - The **test gate runs in each repository with a diff**, with that repository's test command. A repository has a diff if it holds a handoff commit or its branch has commits on top of its base. If none qualifies, every worktree is gated, so a task never reaches verification untested.
- `test_gate.executed` and the hook events carry the repository slug.
- A verification pass compares **one HEAD per repository** with the gate of that repository in the last successful `submit_for_verification` (the trailing green gates of the last implementation Run); `head_changed` fires if any repository moved. A repository gated in an earlier round and reverted since is not compared. Events from before this change have no repository and count for the first one.
- `submit_result` in implementation is rejected with `branch_has_commits` if any repository's branch has commits.
- Reviewers run with the task's directory as cwd.

### Hooks

Hooks are read from each repository's `origin/<base>` and run in each repository of the task, with `LUNASQ_REPOSITORY` in the environment. A block in one repository stops the point: the next repositories do not run on a task that is already escalated. A repository's worktree is only created when that repository has scripts at the point. `after_merge` runs per merged PR, in that PR's repository. `after_delivery` runs per PR, with its URL.

### Delivery

- Only repositories whose branch has commits on top of their base get a PR. The others are left without one. A repository whose PR is already merged is skipped, so a delivery after a conflict in another PR does not open a second one. With no repository with commits, delivery escalates.
- For each repository with commits, in the project's order: commit the evidence, rebase, add trailers, then run that repository's final suite. Any conflict or red suite sends the task back to implementation, and `delivery.conflict` names the `repository`.
- Then, for each repository: commit the evidence, push, create the PR (idempotent), add the risk label, and record the PR in its row.
- With more than one PR, a second pass rewrites each body with a **"Related PRs"** section listing the others (new `GitHubAdapter.updatePrBody`). The section goes right after the goal, so truncation never drops it.
- `verdict_pass` is emitted once, after every PR is open. A retried delivery is safe because each step is idempotent.

### Evidence

The evidence file `lunasq/tasks/<id>.md` is written to **every** worktree of the task, but only committed in the repositories that get a PR. A commit elsewhere would give that repository a diff. `remove` deletes the untracked copy in the repositories without a PR (when the task has one), because herdr refuses to remove a worktree with untracked files without force. The evidence view reads it from any worktree, or from the branch (or after the merge, the base) of any of the task's repositories.

## Consequences

- A single-repo project behaves as before, except that the agent's cwd is now the task's directory with one folder (`<slug>/`) instead of the worktree itself. The skills say to `cd <slug>`.
- A task with several PRs is `completed` once they are all open. A dependent task waits for all of them to merge.
- Every repository of a multi-repo project needs its own test command for its gate to pass. A repository with a diff and no command blocks the verification, as before.
- Refinement hooks (`before_refinement`, `after_refinement`) do not run in a multi-repo project, because refinement there has no worktrees.
- `remove` lists the worktrees of every repository of the project, which costs one `worktree list` per repository.
