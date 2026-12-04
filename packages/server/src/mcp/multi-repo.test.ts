// LunasQ MCP tools in a project with several repositories (docs/decisions/multi-repo-projects.md):
// the spec declares the repositories, and the checks run per repository with a worktree.
import { listEvents } from "@lunasq/db";
import { insertRepository, insertTaskRepository } from "@lunasq/db/test-helpers";
import { TASK_REPOSITORY_ADDED } from "@lunasq/schemas";
import { describe, expect, it } from "vitest";
import { handoffFor, mcpHarness } from "./test-helpers.ts";

const refining = { state: "draft", subState: "running" } as const;
const implementing = { state: "in_progress", subState: "running" } as const;
const verifying = { state: "verification", subState: "running" } as const;

/** Commits of the example implementation handoff. */
const [FIRST, SECOND] = ["3f9c2a1", "b7e04d9c2f"];

/** Harness whose project also has `billing` (with its own suite) and `web`. */
function multiRepo() {
  const h = mcpHarness();
  const billing = insertRepository(h.db, h.project.id, {
    slug: "billing",
    testCommand: "make test",
    baseBranch: "develop",
  });
  const web = insertRepository(h.db, h.project.id, { slug: "web" });
  /** Puts the task in billing with a worktree at /wt/billing. */
  const inBilling = (taskId: string) =>
    insertTaskRepository(h.db, taskId, billing.id, { worktreePath: "/wt/billing" });
  return { h, billing, web, inBilling };
}

describe("get_task_context with several repositories", () => {
  it("lists every repository of the project and only the task's in the task", async () => {
    const { h, inBilling } = multiRepo();
    const { task, call } = await h.session("implement", implementing);
    inBilling(task.id);
    const { body } = await call("get_task_context");
    expect(body).toMatchObject({
      task: {
        workspacePath: `/tasks/${task.id}`,
        repositories: [
          { slug: "repo", path: `/tasks/${task.id}/repo` },
          { slug: "billing", path: `/tasks/${task.id}/billing` },
        ],
      },
      project: {
        repositories: [
          { slug: "repo" },
          { slug: "billing", baseBranch: "develop", testCommand: "make test" },
          { slug: "web", testCommand: null },
        ],
      },
    });
  });
});

describe("submit_spec with several repositories", () => {
  async function submit(repositories: string[] | undefined) {
    const { h } = multiRepo();
    const { run, call } = await h.ready("refine", refining, { approved: false });
    const handoff = handoffFor("refinement", run);
    if (repositories) handoff.body.repositories = repositories;
    return call("submit_spec", { handoff });
  }

  it("requires the repositories the task touches", async () => {
    const result = await submit(undefined);
    expect(result).toMatchObject({
      isError: true,
      body: { error: "spec_mismatch", issues: [{ path: "body.repositories" }] },
    });
    expect(JSON.stringify(result.body)).toContain("repo, billing, web");
  });

  it("rejects a slug that is not the project's", async () => {
    expect(await submit(["billing", "ledger"])).toMatchObject({
      isError: true,
      body: { error: "spec_mismatch", issues: [{ path: "body.repositories[1]" }] },
    });
  });

  it("accepts the project's repositories", async () => {
    expect(await submit(["repo", "billing"])).toMatchObject({ isError: false });
  });
});

describe("submit_for_verification with several repositories", () => {
  it("gates only the repositories with handoff commits, each with its own suite", async () => {
    const { h, billing, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("implement", implementing);
    inBilling(task.id);
    h.commitVerifier.commitsIn.set("/wt/tarea", []);
    h.commitVerifier.commitsIn.set("/wt/billing", [FIRST, SECOND]);

    const result = await call("submit_for_verification", {
      handoff: handoffFor("implementation", run),
    });

    expect(result).toEqual({ isError: false, body: { state: "verification" } });
    expect(h.testGate.calls).toEqual([
      {
        taskId: task.id,
        runId: run.id,
        repositoryId: billing.id,
        repository: "billing",
        worktreePath: "/wt/billing",
        command: "make test",
        trigger: "submit_for_verification",
      },
    ]);
  });

  it("accepts commits spread over several repositories and rejects one that is in none", async () => {
    const { h, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("implement", implementing);
    inBilling(task.id);
    h.commitVerifier.commitsIn.set("/wt/tarea", [FIRST]);
    h.commitVerifier.commitsIn.set("/wt/billing", []);

    const result = await call("submit_for_verification", {
      handoff: handoffFor("implementation", run),
    });

    expect(result).toMatchObject({
      isError: true,
      body: { error: "commits_missing", issues: [{ path: "body.commits[1]" }] },
    });
    expect(h.testGate.calls).toEqual([]);
  });

  it("a dirty worktree in any repository is rejected, naming the file under its folder", async () => {
    const { h, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("implement", implementing);
    inBilling(task.id);
    h.commitVerifier.dirtyIn.set("/wt/tarea", []);
    h.commitVerifier.dirtyIn.set("/wt/billing", ["src/invoice.ts"]);

    const result = await call("submit_for_verification", {
      handoff: handoffFor("implementation", run),
    });

    expect(result).toMatchObject({
      isError: true,
      body: { error: "dirty_worktree", issues: [{ path: "billing/src/invoice.ts" }] },
    });
  });
});

describe("submit_result with several repositories", () => {
  it("in implementation, commits in any repository send it to submit_for_verification", async () => {
    const { h, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("implement", implementing);
    inBilling(task.id);
    h.commitVerifier.aheadIn.add("/wt/billing");

    const result = await call("submit_result", {
      handoff: {
        schemaVersion: 1,
        taskId: task.id,
        runId: run.id,
        phase: "implementation",
        summary: "Ya estaba hecho.",
        title: "Nada que hacer",
        resultKind: "already_implemented",
        result: "El cambio ya existe.",
      },
    });

    expect(result).toMatchObject({ isError: true, body: { error: "branch_has_commits" } });
    expect(JSON.stringify(result.body)).toContain("billing");
  });
});

describe("submit_verdict with several repositories", () => {
  it("a pass whose HEAD moved in one repository goes back to implementation", async () => {
    const { h, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("verify", verifying);
    inBilling(task.id);
    h.gated(task.id, "b".repeat(40), "billing");
    h.commitVerifier.headsIn.set("/wt/billing", "c".repeat(40));

    const result = await call("submit_verdict", {
      handoff: h.verdictFor("verification-pass", run),
    });

    expect(result).toEqual({ isError: false, body: { verdict: "reject" } });
    expect(h.testGate.calls).toEqual([]);
  });

  it("a pass only compares the repositories of the last implementation round", async () => {
    const { h, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("verify", verifying);
    inBilling(task.id);
    // An earlier round gated billing; after a reject the implementer reverted it to its base,
    // so the last round only gated repo.
    h.gated(task.id, "b".repeat(40), "billing");
    h.gated(task.id, "a".repeat(40), "repo", "run-retrabajo");
    h.commitVerifier.headsIn.set("/wt/billing", "c".repeat(40));

    const result = await call("submit_verdict", {
      handoff: h.verdictFor("verification-pass", run),
    });

    expect(result).toEqual({ isError: false, body: { verdict: "pass" } });
    expect(h.testGate.calls.map((c) => [c.repository, c.trigger])).toEqual([
      ["repo", "verdict_pass"],
    ]);
  });

  it("a pass runs the suite again in every gated repository", async () => {
    const { h, inBilling } = multiRepo();
    const { task, run, call } = await h.ready("verify", verifying);
    inBilling(task.id);
    h.gated(task.id, "b".repeat(40), "billing");
    h.commitVerifier.headsIn.set("/wt/billing", "b".repeat(40));

    const result = await call("submit_verdict", {
      handoff: h.verdictFor("verification-pass", run),
    });

    expect(result).toEqual({ isError: false, body: { verdict: "pass" } });
    expect(h.testGate.calls.map((c) => [c.repository, c.trigger])).toEqual([
      ["repo", "verdict_pass"],
      ["billing", "verdict_pass"],
    ]);
  });
});

describe("add_repository", () => {
  it("adds the worktree, records why once and returns its folder", async () => {
    const { h, billing } = multiRepo();
    const { task, run, call } = await h.ready("implement", implementing);
    h.taskWorkspaces.onAdd = (taskId, repositoryId) =>
      insertTaskRepository(h.db, taskId, repositoryId, { worktreePath: "/wt/billing" });
    const args = { slug: "billing", reason: "the invoice model lives there" };

    const first = await call("add_repository", args);
    const again = await call("add_repository", args);

    for (const result of [first, again]) {
      expect(result).toEqual({
        isError: false,
        body: { repository: "billing", path: `/tasks/${task.id}/billing` },
      });
    }
    expect(h.taskWorkspaces.added).toEqual([
      { taskId: task.id, repositoryId: billing.id },
      { taskId: task.id, repositoryId: billing.id },
    ]);
    const added = listEvents(h.db, task.id).filter((e) => e.type === TASK_REPOSITORY_ADDED);
    expect(added.map((e) => e.payload)).toEqual([
      { runId: run.id, repository: "billing", reason: "the invoice model lives there" },
    ]);
  });

  it("rejects a slug that is not the project's and lists the ones it has", async () => {
    const { h } = multiRepo();
    const { call } = await h.ready("implement", implementing);
    const result = await call("add_repository", { slug: "ledger", reason: "x" });
    expect(result).toMatchObject({ isError: true, body: { error: "repository_not_found" } });
    expect(JSON.stringify(result.body)).toContain("repo, billing, web");
    expect(h.taskWorkspaces.added).toEqual([]);
  });

  it("answers worktree_failed when the worktree cannot be created, without recording it", async () => {
    const { h } = multiRepo();
    const { task, call } = await h.ready("implement", implementing);
    h.taskWorkspaces.failure = new Error("bootstrap_failed: ERR_PNPM");
    const result = await call("add_repository", { slug: "billing", reason: "x" });
    expect(result).toMatchObject({
      isError: true,
      body: { error: "worktree_failed", message: "bootstrap_failed: ERR_PNPM" },
    });
    expect(listEvents(h.db, task.id).some((e) => e.type === TASK_REPOSITORY_ADDED)).toBe(false);
  });
});
