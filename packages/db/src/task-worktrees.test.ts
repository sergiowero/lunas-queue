import { specContentExample } from "@lunasq/schemas/testing";
import { describe, expect, it } from "vitest";
import { SpecRepository } from "./specs.ts";
import { TaskWorktreeRepository } from "./task-worktrees.ts";
import { insertProject, insertRepository, insertTask, migratedDatabase } from "./test-helpers.ts";

function setup() {
  const db = migratedDatabase();
  const project = insertProject(db);
  return { db, project, repo: new TaskWorktreeRepository(db) };
}

describe("TaskWorktreeRepository", () => {
  it("reads state, PR, branch and worktree of a task", () => {
    const { db, project, repo } = setup();
    const task = insertTask(db, project.id, { state: "completed", prState: "open" });
    expect(repo.get(task.id)).toEqual({
      id: task.id,
      number: task.number,
      projectId: project.id,
      state: "completed",
      prState: "open",
      resultKind: null,
      branch: null,
      repositories: [],
      plannedRepositories: null,
    });
    expect(repo.get("no-existe")).toBeNull();
  });

  it("stores the worktree and keeps the branch when clearing it", () => {
    const { db, project, repo } = setup();
    const task = insertTask(db, project.id);
    const repositoryId = project.repositoryId;
    repo.recordWorktree(task.id, {
      repositoryId,
      branch: `lunasq/${task.id}`,
      worktreePath: "/wt/a",
    });
    repo.recordWorktree(task.id, {
      repositoryId,
      branch: `lunasq/${task.id}`,
      worktreePath: "/wt/b",
    });
    expect(repo.get(task.id)).toMatchObject({
      branch: `lunasq/${task.id}`,
      repositories: [{ repositoryId, worktreePath: "/wt/b", prUrl: null, prState: null }],
    });

    repo.clearWorktreePath(task.id, repositoryId);
    repo.clearWorktreePath(task.id, repositoryId);
    expect(repo.get(task.id)).toMatchObject({
      branch: `lunasq/${task.id}`,
      repositories: [{ repositoryId, worktreePath: null }],
    });
  });

  it("recordWorktree throws if the task does not exist", () => {
    const { repo } = setup();
    expect(() =>
      repo.recordWorktree("no-existe", {
        repositoryId: crypto.randomUUID(),
        branch: "b",
        worktreePath: "/p",
      }),
    ).toThrow(/no-existe/);
  });

  it("releasable lists the canceled, merged or with-Result tasks that keep their worktree", () => {
    const { db, project, repo } = setup();
    const withWt = (overrides: Parameters<typeof insertTask>[2]) => {
      const task = insertTask(db, project.id, overrides);
      repo.recordWorktree(task.id, {
        repositoryId: project.repositoryId,
        branch: `lunasq/${task.id}`,
        worktreePath: `/wt/${task.id}`,
      });
      return task;
    };
    const cancelled = withWt({ state: "cancelled" });
    const merged = withWt({ state: "completed", prState: "merged" });
    const withResult = withWt({ state: "completed", subState: null, resultKind: "research" });
    withWt({ state: "completed", prState: "open" });
    withWt({ state: "verification", subState: "running", prState: "merged" });
    withWt({ state: "in_progress", subState: "queued" });
    insertTask(db, project.id, { state: "cancelled" });

    expect(
      repo
        .releasable()
        .map((t) => t.id)
        .sort(),
    ).toEqual([cancelled.id, merged.id, withResult.id].sort());
  });

  it("keeps a worktree per repository and reads the repositories the approved spec plans", () => {
    const { db, project, repo } = setup();
    const second = insertRepository(db, project.id, { slug: "billing" });
    const task = insertTask(db, project.id, { state: "draft", subState: "running" });
    const branch = `lunasq/${task.id}`;
    repo.recordWorktree(task.id, { repositoryId: second.id, branch, worktreePath: "/wt/billing" });
    repo.recordWorktree(task.id, {
      repositoryId: project.repositoryId,
      branch,
      worktreePath: "/wt/a",
    });
    expect(
      repo
        .get(task.id)
        ?.repositories.map((r) => r.worktreePath)
        .sort(),
    ).toEqual(["/wt/a", "/wt/billing"]);

    const specs = new SpecRepository(db);
    const submitted = specs.submit(task.id, { ...specContentExample(), repositories: ["billing"] });
    if (!submitted.ok) throw new Error("spec not stored");
    expect(repo.get(task.id)?.plannedRepositories).toBeNull();
    expect(specs.approve(task.id, 1).ok).toBe(true);
    expect(repo.get(task.id)?.plannedRepositories).toEqual(["billing"]);
  });
});
