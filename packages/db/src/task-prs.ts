// Tasks' PRs (ADR uw-14-adapter-github, docs/decisions/multi-repo-projects.md): one per repository of
// the task in task_repositories, with `tasks.pr_state` as their aggregate. It only touches PRs: the task's
// state changes only through task-transitions (ADR 0007), also when a PR in conflict
// reopens it (ADR pr-en-conflicto). Each change leaves its event published in
// the outbox, so the scheduler recalculates the ready set when a PR is merged or closed.
import {
  type ObservedPrState,
  type PrTrackingStore,
  prStateChange,
  type TrackedPr,
} from "@lunasq/domain";
import {
  DELIVERY_CONFLICT,
  DeliveryConflictPayload,
  TASK_PR_OPENED,
  TASK_PR_STATE_CHANGED,
  TaskPrOpenedPayload,
  TaskPrStateChangedPayload,
} from "@lunasq/schemas";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { LunasqDatabase } from "./client.ts";
import { appendEvent } from "./event-log.ts";
import { projectRepositories, runs, taskRepositories, tasks } from "./schema.ts";
import { refreshTaskPrState } from "./task-repositories.ts";
import { applyTransition } from "./task-transitions.ts";

export type TaskPrErrorCode =
  | "task_not_found"
  | "repository_not_found"
  | "pr_already_merged"
  | "pr_already_open";

export class TaskPrError extends Error {
  readonly code: TaskPrErrorCode;

  constructor(code: TaskPrErrorCode, message: string) {
    super(message);
    this.name = "TaskPrError";
    this.code = code;
  }
}

export class TaskPrRepository implements PrTrackingStore {
  private readonly db: LunasqDatabase;

  constructor(db: LunasqDatabase) {
    this.db = db;
  }

  listOpen(): TrackedPr[] {
    return this.db
      .select({
        taskId: taskRepositories.taskId,
        repositoryId: taskRepositories.repositoryId,
        url: taskRepositories.prUrl,
      })
      .from(taskRepositories)
      .where(and(eq(taskRepositories.prState, "open"), isNotNull(taskRepositories.prUrl)))
      .orderBy(asc(taskRepositories.createdAt), asc(taskRepositories.taskId))
      .all()
      .flatMap((row) => (row.url ? [{ ...row, url: row.url }] : []));
  }

  recordPrOpened(taskId: string, repositoryId: string, url: string): boolean {
    const base = TaskPrOpenedPayload.parse({ url, previousUrl: null });
    return this.#write((tx) => {
      const task = tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) throw new TaskPrError("task_not_found", `task ${taskId} does not exist`);
      const repo = tx
        .select({ slug: projectRepositories.slug })
        .from(projectRepositories)
        .where(eq(projectRepositories.id, repositoryId))
        .get();
      if (!repo) {
        throw new TaskPrError("repository_not_found", `repository ${repositoryId} does not exist`);
      }
      const row = tx
        .select({ prUrl: taskRepositories.prUrl, prState: taskRepositories.prState })
        .from(taskRepositories)
        .where(
          and(eq(taskRepositories.taskId, taskId), eq(taskRepositories.repositoryId, repositoryId)),
        )
        .get();
      if (row?.prUrl === url && row.prState === "open") return false;
      if (row?.prState === "merged") {
        throw new TaskPrError(
          "pr_already_merged",
          `the PR of ${taskId} in ${repo.slug} was already merged: ${row.prUrl}`,
        );
      }
      // Replacing an open PR would take it out of the poller: if a human merges it, nobody would see it.
      if (row?.prState === "open") {
        throw new TaskPrError(
          "pr_already_open",
          `task ${taskId} already has ${row.prUrl} open in ${repo.slug}`,
        );
      }
      tx.insert(taskRepositories)
        .values({ taskId, repositoryId, prUrl: url, prState: "open" })
        .onConflictDoUpdate({
          target: [taskRepositories.taskId, taskRepositories.repositoryId],
          set: { prUrl: url, prState: "open" },
        })
        .run();
      refreshTaskPrState(tx, taskId);
      const previousUrl = row?.prUrl && row.prUrl !== url ? row.prUrl : null;
      appendEvent(
        tx,
        {
          taskId,
          type: TASK_PR_OPENED,
          actor: "system",
          payload: { ...base, repository: repo.slug, previousUrl },
        },
        { publish: true },
      );
      return true;
    });
  }

  recordPrState(taskId: string, observed: ObservedPrState): boolean {
    return this.#write((tx) => {
      const row = tx
        .select({
          repositoryId: taskRepositories.repositoryId,
          prState: taskRepositories.prState,
          slug: projectRepositories.slug,
        })
        .from(taskRepositories)
        .innerJoin(projectRepositories, eq(projectRepositories.id, taskRepositories.repositoryId))
        .where(and(eq(taskRepositories.taskId, taskId), eq(taskRepositories.prUrl, observed.url)))
        .get();
      // A PR different from the current ones (an old one of the task) changes nothing.
      if (!row) return false;
      const to = prStateChange(row.prState, observed.state);
      if (!to) return false;
      tx.update(taskRepositories)
        .set({ prState: to })
        .where(
          and(
            eq(taskRepositories.taskId, taskId),
            eq(taskRepositories.repositoryId, row.repositoryId),
            eq(taskRepositories.prState, "open"),
          ),
        )
        .run();
      const taskPrState = refreshTaskPrState(tx, taskId) ?? to;
      const payload = TaskPrStateChangedPayload.parse({
        url: observed.url,
        repository: row.slug,
        from: "open",
        to,
        taskPrState,
        at: observed.at?.toISOString() ?? null,
      });
      appendEvent(
        tx,
        { taskId, type: TASK_PR_STATE_CHANGED, actor: "system", payload },
        { publish: true },
      );
      return true;
    });
  }

  recordPrConflict(taskId: string, url: string): boolean {
    return this.#recordPrFailure(taskId, url, "pr_conflict", null);
  }

  recordPrCiFailure(taskId: string, url: string, output: string): boolean {
    return this.#recordPrFailure(taskId, url, "ci_failed", output);
  }

  #recordPrFailure(
    taskId: string,
    url: string,
    reason: "pr_conflict" | "ci_failed",
    output: string | null,
  ): boolean {
    return this.#write((tx) => {
      const row = tx
        .select({
          state: tasks.state,
          prState: taskRepositories.prState,
          slug: projectRepositories.slug,
          baseBranch: projectRepositories.baseBranch,
        })
        .from(taskRepositories)
        .innerJoin(tasks, eq(tasks.id, taskRepositories.taskId))
        .innerJoin(projectRepositories, eq(projectRepositories.id, taskRepositories.repositoryId))
        .where(and(eq(taskRepositories.taskId, taskId), eq(taskRepositories.prUrl, url)))
        .get();
      if (row?.state !== "completed" || row.prState !== "open") return false;
      // The Run of the verifier that gave the delivered pass: the event requires it and audits it.
      const verifier = tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.taskId, taskId), eq(runs.phase, "verify")))
        .orderBy(desc(runs.startedAt), desc(sql`rowid`))
        .limit(1)
        .get();
      if (!verifier) return false;
      const moved = applyTransition(tx, {
        taskId,
        actor: "system",
        command: { type: "delivery_conflict" },
        expected: { state: "completed", subState: null },
      });
      if (!moved.ok) return false;
      const payload = DeliveryConflictPayload.parse({
        runId: verifier.id,
        reason,
        repository: row.slug,
        baseBranch: row.baseBranch,
        files: [],
        output,
      });
      appendEvent(
        tx,
        { taskId, type: DELIVERY_CONFLICT, actor: "system", payload },
        { publish: true },
      );
      return true;
    });
  }

  // IMMEDIATE takes the write lock before reading: two pollers (server and CLI) do not record
  // the same merge twice.
  #write<T>(fn: (tx: Parameters<Parameters<LunasqDatabase["transaction"]>[0]>[0]) => T): T {
    return this.db.transaction(fn, { behavior: "immediate" });
  }
}
