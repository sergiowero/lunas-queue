// Rules of the lifecycle of a task's worktree (docs/design.md §Worktree lifecycle,
// docs/decisions/0012-ciclo-de-vida-worktrees.md): branch name and when a worktree is no longer needed.
import type { PrState, ResultKind, TaskState } from "@lunasq/schemas";

export const TASK_BRANCH_PREFIX = "lunasq/";

/** A single ref segment safe for git (the task UUIDs meet it). */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Task branch: deterministic, one per task, never shared. */
export function taskBranch(taskId: string): string {
  if (!SAFE_SEGMENT.test(taskId)) {
    throw new Error(`invalid task id for a branch: ${JSON.stringify(taskId)}`);
  }
  return `${TASK_BRANCH_PREFIX}${taskId}`;
}

/** The task id if `branch` is a LunasQ branch; otherwise undefined. */
export function taskIdFromBranch(branch: string): string | undefined {
  if (!branch.startsWith(TASK_BRANCH_PREFIX)) return undefined;
  const id = branch.slice(TASK_BRANCH_PREFIX.length);
  return SAFE_SEGMENT.test(id) ? id : undefined;
}

export type WorktreeTaskView = {
  state: TaskState;
  prState: PrState | null;
  /** Task completed with a Result (submit_result): it has no PR to wait for. */
  resultKind?: ResultKind | null;
};

/**
 * The task no longer needs its worktree: it was cancelled, its PR was merged or it was completed with a Result.
 * completed arrives with the PR open and the task can return to in progress, so it is not enough.
 */
export function worktreeReleased(task: WorktreeTaskView): boolean {
  if (task.state === "cancelled") return true;
  return task.state === "completed" && (task.prState === "merged" || Boolean(task.resultKind));
}

/**
 * Removing the worktree may discard uncommitted changes (the branch is always kept). Only a cancelled
 * task accepts that; merged or Result-completed tasks and orphans of unknown tasks never force.
 */
export function worktreeForceRemovable(task: WorktreeTaskView): boolean {
  return task.state === "cancelled";
}

export type OrphanReason = "task_not_found" | "task_released";

export type OrphanWorktree<W> = { worktree: W; taskId: string; reason: OrphanReason };

/**
 * Worktrees of LunasQ whose task does not exist or has already released them. Those of foreign branches (or at HEAD
 * detached) are never touched.
 */
export function findOrphanWorktrees<W extends { branch?: string }>(
  worktrees: readonly W[],
  lookup: (taskId: string) => WorktreeTaskView | undefined,
): OrphanWorktree<W>[] {
  const orphans: OrphanWorktree<W>[] = [];
  for (const worktree of worktrees) {
    const taskId = worktree.branch === undefined ? undefined : taskIdFromBranch(worktree.branch);
    if (taskId === undefined) continue;
    const task = lookup(taskId);
    if (!task) orphans.push({ worktree, taskId, reason: "task_not_found" });
    else if (worktreeReleased(task)) orphans.push({ worktree, taskId, reason: "task_released" });
  }
  return orphans;
}

/** One repository a task works in (docs/decisions/multi-repo-projects.md). */
export type TaskRepositoryRecord = {
  repositoryId: string;
  /** Saved only when the worktree is ready (bootstrap included) and deleted when it is removed. */
  worktreePath: string | null;
  prUrl: string | null;
  prState: PrState | null;
};

export type TaskWorktreeRecord = WorktreeTaskView & {
  id: string;
  /** Task number (#N): identifies the task in the herdr labels. */
  number: number;
  projectId: string;
  /** The same branch in every repository of the task. */
  branch: string | null;
  /** Repositories the task already works in, in the project's order. */
  repositories: TaskRepositoryRecord[];
  /**
   * Slugs the approved spec declares (the ones implementation works in); null without an approved
   * spec or when the spec does not name them, which means all the project's repositories.
   */
  plannedRepositories: string[] | null;
};

/** Read and write port of the task branch and its worktrees: db implements it. */
export interface TaskWorktreeStore {
  get(taskId: string): TaskWorktreeRecord | null;
  /** Adds the repository to the task if it was not there. Throws if the task does not exist. */
  recordWorktree(
    taskId: string,
    worktree: { repositoryId: string; branch: string; worktreePath: string },
  ): void;
  /** Keeps the branch: `worktree remove` does not delete it. */
  clearWorktreePath(taskId: string, repositoryId: string): void;
}

/**
 * Id of the herdr workspace of each repository of a project (docs/design.md §Dispatch sequence,
 * step 2). It is a hint: herdr is ephemeral and `ensureWorkspace` revalidates it; db implements it.
 */
export interface ProjectWorkspaceStore {
  get(repositoryId: string): string | null;
  record(repositoryId: string, workspaceId: string): void;
}

/**
 * Repositories a task works in when the agent of `phase` runs: the ones it already has, plus in
 * implementation, verification and delivery the ones the approved spec declares. A spec without a
 * list was approved while the project had one repository: it means all of them only for a task that
 * has none yet, so adding a repository to the project does not enlarge the tasks in flight. A
 * project with a single repository always works in it, refinement included.
 */
export function taskRepositoryIds(
  task: Pick<TaskWorktreeRecord, "repositories" | "plannedRepositories">,
  repositories: readonly { id: string; slug: string }[],
  phase: "refine" | "implement" | "verify" | "deliver",
): string[] {
  const ids = new Set(task.repositories.map((r) => r.repositoryId));
  if (repositories.length === 1) {
    for (const repo of repositories) ids.add(repo.id);
  } else if (phase !== "refine") {
    const planned = task.plannedRepositories;
    const all = planned === null && ids.size === 0;
    for (const repo of repositories) {
      if (all || planned?.includes(repo.slug)) ids.add(repo.id);
    }
  }
  // In the project's order, so every phase sees the folders the same way.
  return repositories.filter((repo) => ids.has(repo.id)).map((repo) => repo.id);
}
