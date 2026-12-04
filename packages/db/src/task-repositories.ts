// Repositories of each task (docs/decisions/multi-repo-projects.md): reading them for the Task
// entity and keeping `tasks.pr_state` as the aggregate of their PRs.
import { aggregatePrState } from "@lunasq/domain";
import type { PrState, TaskRepository } from "@lunasq/schemas";
import { asc, eq, inArray } from "drizzle-orm";
import type { LunasqDatabase } from "./client.ts";
import { projectRepositories, taskRepositories, tasks } from "./schema.ts";

type Reader = Pick<LunasqDatabase, "select">;
type Writer = Pick<LunasqDatabase, "select" | "update">;

/** The repositories of each task, in the project's order. Tasks without any get an empty list. */
export function loadTaskRepositories(db: Reader, taskIds: string[]): Map<string, TaskRepository[]> {
  const byTask = new Map<string, TaskRepository[]>(taskIds.map((id) => [id, []]));
  if (taskIds.length === 0) return byTask;
  const rows = db
    .select({
      taskId: taskRepositories.taskId,
      repositoryId: taskRepositories.repositoryId,
      slug: projectRepositories.slug,
      worktreePath: taskRepositories.worktreePath,
      prUrl: taskRepositories.prUrl,
      prState: taskRepositories.prState,
    })
    .from(taskRepositories)
    .innerJoin(projectRepositories, eq(projectRepositories.id, taskRepositories.repositoryId))
    .where(inArray(taskRepositories.taskId, taskIds))
    .orderBy(asc(projectRepositories.position))
    .all();
  for (const { taskId, ...repo } of rows) byTask.get(taskId)?.push(repo);
  return byTask;
}

/** Recomputes `tasks.pr_state` from the task's PRs; returns the aggregate. */
export function refreshTaskPrState(tx: Writer, taskId: string): PrState | null {
  const states = tx
    .select({ prState: taskRepositories.prState })
    .from(taskRepositories)
    .where(eq(taskRepositories.taskId, taskId))
    .all()
    .map((r) => r.prState);
  const aggregate = aggregatePrState(states);
  tx.update(tasks).set({ prState: aggregate }).where(eq(tasks.id, taskId)).run();
  return aggregate;
}
