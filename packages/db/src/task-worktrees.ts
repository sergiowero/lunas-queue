// Branch and worktrees of the tasks (ADR 0012, docs/decisions/multi-repo-projects.md). It only
// touches the branch and the worktree paths: state, sub-state and iteration change only through
// task-transitions (ADR 0007).
import type { TaskWorktreeRecord, TaskWorktreeStore } from "@lunasq/domain";
import { and, desc, eq, exists, inArray, isNotNull, or } from "drizzle-orm";
import type { LunasqDatabase } from "./client.ts";
import { specs, taskRepositories, tasks } from "./schema.ts";
import { requireTaskNumber } from "./tasks.ts";

const columns = {
  id: tasks.id,
  number: tasks.number,
  projectId: tasks.projectId,
  state: tasks.state,
  prState: tasks.prState,
  resultKind: tasks.resultKind,
  branch: tasks.branch,
};

type Row = Pick<typeof tasks.$inferSelect, keyof typeof columns>;

export class TaskWorktreeRepository implements TaskWorktreeStore {
  private readonly db: LunasqDatabase;

  constructor(db: LunasqDatabase) {
    this.db = db;
  }

  get(taskId: string): TaskWorktreeRecord | null {
    const row = this.db.select(columns).from(tasks).where(eq(tasks.id, taskId)).get();
    return row ? (this.#records([row])[0] ?? null) : null;
  }

  recordWorktree(
    taskId: string,
    worktree: { repositoryId: string; branch: string; worktreePath: string },
  ): void {
    this.db.transaction((tx) => {
      const updated = tx
        .update(tasks)
        .set({ branch: worktree.branch })
        .where(eq(tasks.id, taskId))
        .returning({ id: tasks.id })
        .all();
      if (updated.length === 0) throw new Error(`task ${taskId} does not exist`);
      tx.insert(taskRepositories)
        .values({
          taskId,
          repositoryId: worktree.repositoryId,
          worktreePath: worktree.worktreePath,
        })
        .onConflictDoUpdate({
          target: [taskRepositories.taskId, taskRepositories.repositoryId],
          set: { worktreePath: worktree.worktreePath },
        })
        .run();
    });
  }

  /**
   * Tasks that no longer use their worktrees and keep some: canceled, or completed with their PRs
   * merged or with a Result (docs/design.md §Worktree lifecycle). Reconciliation removes them.
   */
  releasable(): TaskWorktreeRecord[] {
    const rows = this.db
      .select(columns)
      .from(tasks)
      .where(
        and(
          exists(
            this.db
              .select({ one: taskRepositories.taskId })
              .from(taskRepositories)
              .where(
                and(
                  eq(taskRepositories.taskId, tasks.id),
                  isNotNull(taskRepositories.worktreePath),
                ),
              ),
          ),
          // The same rule as worktreeReleased (domain): canceled, or completed and merged or with
          // Resultado.
          or(
            eq(tasks.state, "cancelled"),
            and(
              eq(tasks.state, "completed"),
              or(eq(tasks.prState, "merged"), isNotNull(tasks.resultKind)),
            ),
          ),
        ),
      )
      .all();
    return this.#records(rows);
  }

  clearWorktreePath(taskId: string, repositoryId: string): void {
    this.db
      .update(taskRepositories)
      .set({ worktreePath: null })
      .where(
        and(eq(taskRepositories.taskId, taskId), eq(taskRepositories.repositoryId, repositoryId)),
      )
      .run();
  }

  #records(rows: Row[]): TaskWorktreeRecord[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const repos = this.db
      .select({
        taskId: taskRepositories.taskId,
        repositoryId: taskRepositories.repositoryId,
        worktreePath: taskRepositories.worktreePath,
        prUrl: taskRepositories.prUrl,
        prState: taskRepositories.prState,
      })
      .from(taskRepositories)
      .where(inArray(taskRepositories.taskId, ids))
      .all();
    const planned = this.db
      .select({ taskId: specs.taskId, repositories: specs.repositories })
      .from(specs)
      .where(and(inArray(specs.taskId, ids), eq(specs.approval, "approved")))
      .orderBy(desc(specs.version))
      .all();
    return rows.map((row) => ({
      ...row,
      number: requireTaskNumber(row.number),
      repositories: repos
        .filter((r) => r.taskId === row.id)
        .map(({ taskId: _taskId, ...repo }) => repo),
      plannedRepositories: planned.find((p) => p.taskId === row.id)?.repositories ?? null,
    }));
  }
}
