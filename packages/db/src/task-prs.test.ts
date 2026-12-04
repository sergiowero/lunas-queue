import {
  DELIVERY_CONFLICT,
  TASK_PR_OPENED,
  TASK_PR_STATE_CHANGED,
  TaskPrOpenedPayload,
  TaskPrStateChangedPayload,
} from "@lunasq/schemas";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { listEvents } from "./event-log.ts";
import { listPendingOutbox } from "./outbox.ts";
import { projectRepositories, taskRepositories, tasks } from "./schema.ts";
import { TaskPrRepository } from "./task-prs.ts";
import {
  insertProject,
  insertRepository,
  insertRun,
  insertTask,
  migratedDatabase,
} from "./test-helpers.ts";

const url = "https://github.com/sergiowero/demo/pull/1";
const otherUrl = "https://github.com/sergiowero/demo/pull/2";
const mergedAt = new Date("2026-10-29T17:54:13.000Z");

function setup() {
  const db = migratedDatabase();
  const project = insertProject(db);
  const prs = new TaskPrRepository(db);
  // Every PR of these tests is in the project's single repository.
  const repo = {
    recordPrOpened: (taskId: string, prUrl: string) =>
      prs.recordPrOpened(taskId, project.repositoryId, prUrl),
    recordPrState: prs.recordPrState.bind(prs),
    recordPrConflict: prs.recordPrConflict.bind(prs),
    recordPrCiFailure: prs.recordPrCiFailure.bind(prs),
    listOpen: prs.listOpen.bind(prs),
  };
  const repository = db
    .select()
    .from(projectRepositories)
    .where(eq(projectRepositories.id, project.repositoryId))
    .get();
  if (!repository) throw new Error("missing repository");
  const task = insertTask(db, project.id, { state: "completed", subState: null });
  const row = () => {
    const taskRow = db.select().from(tasks).where(eq(tasks.id, task.id)).get();
    const pr = db.select().from(taskRepositories).where(eq(taskRepositories.taskId, task.id)).get();
    return taskRow && { ...taskRow, prUrl: pr?.prUrl ?? null };
  };
  const prEvents = () => listEvents(db, task.id).filter((e) => e.type.startsWith("task.pr_"));
  return { db, project, repository, prs, repo, task, row, prEvents };
}

describe("TaskPrRepository.recordPrOpened", () => {
  it("stores URL and open state with its published event", () => {
    const { db, repository, repo, task, row, prEvents } = setup();
    expect(repo.recordPrOpened(task.id, url)).toBe(true);
    expect(row()).toMatchObject({ prUrl: url, prState: "open" });
    const [event] = prEvents();
    expect(event).toMatchObject({ type: TASK_PR_OPENED, actor: "system" });
    expect(TaskPrOpenedPayload.parse(event?.payload)).toEqual({
      url,
      repository: repository.slug,
      previousUrl: null,
    });
    expect(listPendingOutbox(db).map((m) => m.message.topic)).toContain(TASK_PR_OPENED);
  });

  it("repeating it does not duplicate the event", () => {
    const { repo, task, prEvents } = setup();
    repo.recordPrOpened(task.id, url);
    expect(repo.recordPrOpened(task.id, url)).toBe(false);
    expect(prEvents()).toHaveLength(1);
  });

  it("a new PR after a close without merge replaces the previous one", () => {
    const { repo, task, row, prEvents } = setup();
    repo.recordPrOpened(task.id, url);
    repo.recordPrState(task.id, { url, state: "closed", at: null });
    expect(repo.recordPrOpened(task.id, otherUrl)).toBe(true);
    expect(row()).toMatchObject({ prUrl: otherUrl, prState: "open" });
    expect(TaskPrOpenedPayload.parse(prEvents().at(-1)?.payload).previousUrl).toBe(url);
  });

  it("the same PR reopened on GitHub goes back to open", () => {
    const { repo, task, row } = setup();
    repo.recordPrOpened(task.id, url);
    repo.recordPrState(task.id, { url, state: "closed", at: null });
    expect(repo.recordPrOpened(task.id, url)).toBe(true);
    expect(row()?.prState).toBe("open");
  });

  it("rejects opening another PR if the current one was already merged or if the task does not exist", () => {
    const { repo, task } = setup();
    repo.recordPrOpened(task.id, url);
    repo.recordPrState(task.id, { url, state: "merged", at: mergedAt });
    expect(() => repo.recordPrOpened(task.id, otherUrl)).toThrow(
      expect.objectContaining({ code: "pr_already_merged" }),
    );
    expect(() => repo.recordPrOpened(crypto.randomUUID(), url)).toThrow(
      expect.objectContaining({ code: "task_not_found" }),
    );
  });

  it("rejects another PR while the current one is still open", () => {
    const { repo, task, row } = setup();
    repo.recordPrOpened(task.id, url);
    expect(() => repo.recordPrOpened(task.id, otherUrl)).toThrow(
      expect.objectContaining({ code: "pr_already_open" }),
    );
    expect(row()?.prUrl).toBe(url);
  });

  it("rejects an invalid URL without writing anything", () => {
    const { repo, task, row } = setup();
    expect(() => repo.recordPrOpened(task.id, "no-es-url")).toThrow();
    expect(row()?.prUrl).toBeNull();
  });
});

describe("TaskPrRepository.recordPrState", () => {
  it("records the merge with its time, only once, and publishes it", () => {
    const { db, repository, repo, task, row, prEvents } = setup();
    repo.recordPrOpened(task.id, url);
    expect(repo.recordPrState(task.id, { url, state: "merged", at: mergedAt })).toBe(true);
    expect(row()?.prState).toBe("merged");
    const event = prEvents().at(-1);
    expect(event).toMatchObject({ type: TASK_PR_STATE_CHANGED, actor: "system" });
    expect(TaskPrStateChangedPayload.parse(event?.payload)).toEqual({
      url,
      repository: repository.slug,
      from: "open",
      to: "merged",
      taskPrState: "merged",
      at: mergedAt.toISOString(),
    });
    expect(listPendingOutbox(db).map((m) => m.message.topic)).toContain(TASK_PR_STATE_CHANGED);

    expect(repo.recordPrState(task.id, { url, state: "merged", at: mergedAt })).toBe(false);
    expect(prEvents()).toHaveLength(2);
  });

  it("ignores what is not a valid change of the current PR", () => {
    const { repo, task, row, prEvents } = setup();
    expect(repo.recordPrState(task.id, { url, state: "merged", at: null })).toBe(false);
    repo.recordPrOpened(task.id, url);
    expect(repo.recordPrState(task.id, { url, state: "open", at: null })).toBe(false);
    // Another PR (e.g. an old one of the task) does not touch the current one.
    expect(repo.recordPrState(task.id, { url: otherUrl, state: "merged", at: null })).toBe(false);
    repo.recordPrState(task.id, { url, state: "merged", at: mergedAt });
    expect(repo.recordPrState(task.id, { url, state: "closed", at: null })).toBe(false);
    expect(row()?.prState).toBe("merged");
    expect(prEvents().map((e) => e.type)).toEqual([TASK_PR_OPENED, TASK_PR_STATE_CHANGED]);
    expect(repo.recordPrState(crypto.randomUUID(), { url, state: "merged", at: null })).toBe(false);
  });

  it("the merge updates updatedAt, which the scheduler uses as readySince", () => {
    const { db, repo, task, row } = setup();
    repo.recordPrOpened(task.id, url);
    const old = new Date("2020-01-01T00:00:00.000Z");
    db.$client.prepare("update tasks set updated_at = ? where id = ?").run(old.getTime(), task.id);
    repo.recordPrState(task.id, { url, state: "merged", at: mergedAt });
    expect(row()?.updatedAt.getTime()).toBeGreaterThan(old.getTime());
  });
});

describe("TaskPrRepository.listOpen", () => {
  it("lists only the tasks with an open PR", () => {
    const { db, project, repo, task } = setup();
    const merged = insertTask(db, project.id);
    const sinPr = insertTask(db, project.id);
    repo.recordPrOpened(task.id, url);
    repo.recordPrOpened(merged.id, otherUrl);
    repo.recordPrState(merged.id, { url: otherUrl, state: "merged", at: null });
    expect(repo.listOpen()).toEqual([{ taskId: task.id, repositoryId: project.repositoryId, url }]);
    expect(repo.listOpen().some((p) => p.taskId === sinPr.id)).toBe(false);
  });
});

describe("TaskPrRepository.recordPrConflict", () => {
  it("sends the completed task back to in_progress with the conflict published", () => {
    const { db, repository, repo, task, row } = setup();
    const verifier = insertRun(db, task.id, { phase: "verify" });
    repo.recordPrOpened(task.id, url);
    expect(repo.recordPrConflict(task.id, url)).toBe(true);
    expect(row()).toMatchObject({ state: "in_progress", subState: "queued", prState: "open" });
    const conflict = listEvents(db, task.id).find((e) => e.type === DELIVERY_CONFLICT);
    expect(conflict?.payload).toEqual({
      runId: verifier.id,
      reason: "pr_conflict",
      repository: repository.slug,
      baseBranch: repository.baseBranch,
      files: [],
      output: null,
    });
    expect(listPendingOutbox(db).map((m) => m.message.topic)).toContain(DELIVERY_CONFLICT);
  });

  it("repeating it while the PR is still in conflict neither reopens nor duplicates the event", () => {
    const { db, repo, task } = setup();
    insertRun(db, task.id, { phase: "verify" });
    repo.recordPrOpened(task.id, url);
    repo.recordPrConflict(task.id, url);
    expect(repo.recordPrConflict(task.id, url)).toBe(false);
    expect(listEvents(db, task.id).filter((e) => e.type === DELIVERY_CONFLICT)).toHaveLength(1);
  });

  it("does not touch a task that is not completed, nor a PR that is not the task's open one", () => {
    const { db, project, repo, task, row } = setup();
    insertRun(db, task.id, { phase: "verify" });
    repo.recordPrOpened(task.id, url);
    expect(repo.recordPrConflict(task.id, otherUrl)).toBe(false);
    repo.recordPrState(task.id, { url, state: "merged", at: mergedAt });
    expect(repo.recordPrConflict(task.id, url)).toBe(false);
    expect(row()?.state).toBe("completed");

    const cancelled = insertTask(db, project.id, { state: "cancelled", subState: null });
    insertRun(db, cancelled.id, { phase: "verify" });
    repo.recordPrOpened(cancelled.id, otherUrl);
    expect(repo.recordPrConflict(cancelled.id, otherUrl)).toBe(false);
  });
});

describe("TaskPrRepository.recordPrCiFailure", () => {
  it("sends back to implementation a completed task whose open PR has failed CI", () => {
    const { db, repository, repo, task, row } = setup();
    const verifier = insertRun(db, task.id, { phase: "verify" });
    repo.recordPrOpened(task.id, url);

    expect(
      repo.recordPrCiFailure(task.id, url, "build failed: https://github.com/o/r/actions/1"),
    ).toBe(true);
    expect(row()).toMatchObject({ state: "in_progress", subState: "queued", prState: "open" });
    expect(
      listEvents(db, task.id).find((event) => event.type === DELIVERY_CONFLICT)?.payload,
    ).toEqual({
      runId: verifier.id,
      reason: "ci_failed",
      repository: repository.slug,
      baseBranch: repository.baseBranch,
      files: [],
      output: "build failed: https://github.com/o/r/actions/1",
    });
    expect(listPendingOutbox(db).map((message) => message.message.topic)).toContain(
      DELIVERY_CONFLICT,
    );
  });

  it("does not repeat the rework nor affect another PR or tasks outside completed", () => {
    const { db, project, repo, task } = setup();
    insertRun(db, task.id, { phase: "verify" });
    repo.recordPrOpened(task.id, url);
    expect(repo.recordPrCiFailure(task.id, otherUrl, "build failed")).toBe(false);
    expect(repo.recordPrCiFailure(task.id, url, "build failed")).toBe(true);
    expect(repo.recordPrCiFailure(task.id, url, "build failed")).toBe(false);

    const inProgress = insertTask(db, project.id, { state: "in_progress", subState: "queued" });
    insertRun(db, inProgress.id, { phase: "verify" });
    repo.recordPrOpened(inProgress.id, otherUrl);
    expect(repo.recordPrCiFailure(inProgress.id, otherUrl, "build failed")).toBe(false);
  });
});

describe("TaskPrRepository: one PR per repository", () => {
  it("the task's state is the aggregate of its PRs", () => {
    const { db, project, prs, task, row } = setup();
    const second = insertRepository(db, project.id);
    prs.recordPrOpened(task.id, project.repositoryId, url);
    prs.recordPrOpened(task.id, second.id, otherUrl);
    expect(prs.listOpen().map((p) => p.repositoryId)).toEqual([project.repositoryId, second.id]);

    prs.recordPrState(task.id, { url, state: "merged", at: mergedAt });
    expect(row()?.prState).toBe("open");
    prs.recordPrState(task.id, { url: otherUrl, state: "merged", at: mergedAt });
    expect(row()?.prState).toBe("merged");
    const last = listEvents(db, task.id).at(-1);
    expect(TaskPrStateChangedPayload.parse(last?.payload)).toMatchObject({
      repository: second.slug,
      taskPrState: "merged",
    });
  });

  it("a PR closed without merge leaves the task closed, and a new one reopens it", () => {
    const { db, project, prs, task, row } = setup();
    const second = insertRepository(db, project.id);
    prs.recordPrOpened(task.id, project.repositoryId, url);
    prs.recordPrOpened(task.id, second.id, otherUrl);
    prs.recordPrState(task.id, { url, state: "closed", at: null });
    expect(row()?.prState).toBe("closed");
    prs.recordPrOpened(task.id, project.repositoryId, "https://github.com/sergiowero/demo/pull/3");
    expect(row()?.prState).toBe("open");
  });

  it("rejects a repository that does not exist", () => {
    const { prs, task } = setup();
    expect(() => prs.recordPrOpened(task.id, crypto.randomUUID(), url)).toThrow(
      expect.objectContaining({ code: "repository_not_found" }),
    );
  });
});
