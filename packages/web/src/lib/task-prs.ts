// The PRs of a task: one per repository that delivered one, in the project's order.
import type { TaskRepository } from "@lunasq/schemas";
import type { Json } from "./api.ts";

export type TaskPr = Json<TaskRepository> & { prUrl: string };

export function taskPrs(task: { repositories: Json<TaskRepository>[] }): TaskPr[] {
  return task.repositories.filter((repo): repo is TaskPr => repo.prUrl !== null);
}
