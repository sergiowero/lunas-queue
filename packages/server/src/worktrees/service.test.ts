import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHerdr, FakeProcessRunner, type ProcessInput } from "@lunasq/adapters";
import {
  ProjectRepository,
  ProjectWorkspaceRepository,
  SpecRepository,
  TaskPrRepository,
  TaskWorktreeRepository,
} from "@lunasq/db";
import {
  insertProject,
  insertRepository,
  insertTask,
  migratedDatabase,
} from "@lunasq/db/test-helpers";
import { taskBranch } from "@lunasq/domain";
import { evidencePath } from "@lunasq/schemas";
import { specContentExample } from "@lunasq/schemas/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isWorktreeError, WorktreeService } from "./service.ts";

const isFetch = (c: ProcessInput) => c.command.startsWith("git fetch");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lunasq-task-workspaces-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * A project with its first repository plus one extra repository per slug in `extraRepos`. The
 * first repository's slug is `firstSlug`.
 */
function setup(
  opts: { bootstrap?: string | null; firstSlug?: string; extraRepos?: string[] } = {},
) {
  const db = migratedDatabase();
  const project = insertProject(db, {
    bootstrap: opts.bootstrap === undefined ? "pnpm install" : opts.bootstrap,
    ...(opts.firstSlug !== undefined && { slug: opts.firstSlug }),
  });
  const extra = (opts.extraRepos ?? []).map((slug) =>
    insertRepository(db, project.id, { slug, bootstrap: null }),
  );
  const herdr = new FakeHerdr();
  const processes = new FakeProcessRunner();
  const tasks = new TaskWorktreeRepository(db);
  const projects = new ProjectRepository(db);
  const taskWorkspacesDir = tempDir();
  const service = new WorktreeService({
    herdr,
    processes,
    projects,
    tasks,
    taskWorkspacesDir,
  });
  const bootstraps = () => processes.calls.filter((c) => !isFetch(c));
  const multi = extra.length > 0;
  /** The herdr workspace of a repository (the first one by default), as the service labels it. */
  const repoWorkspace = async (repositoryId = project.repositoryId) => {
    const repo = projects.get(project.id)?.repositories.find((r) => r.id === repositoryId);
    if (!repo) throw new Error(`repository ${repositoryId} not found`);
    const label = multi ? `${project.name} · ${repo.slug}` : project.name;
    return (await herdr.ensureWorkspace({ cwd: repo.localPath, label })).workspace.workspaceId;
  };
  const projectWorkspace = () => repoWorkspace();
  const repoBySlug = (slug: string) => {
    const repo = projects.get(project.id)?.repositories.find((r) => r.slug === slug);
    if (!repo) throw new Error(`repository ${slug} not found`);
    return repo;
  };
  const worktreePath = (taskId: string, repositoryId = project.repositoryId) =>
    tasks.get(taskId)?.repositories.find((r) => r.repositoryId === repositoryId)?.worktreePath ??
    null;
  return {
    db,
    project,
    herdr,
    processes,
    tasks,
    projects,
    service,
    taskWorkspacesDir,
    bootstraps,
    repoWorkspace,
    projectWorkspace,
    repoBySlug,
    worktreePath,
  };
}

/** The symbolic links of the task's directory: name → target. */
function links(dir: string): Record<string, string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const name of names) {
    try {
      out[name] = readlinkSync(join(dir, name));
    } catch {
      // Not a link.
    }
  }
  return out;
}

/** Puts the task in refinement and approves a spec that declares `repositories`. */
function approveSpec(
  db: ReturnType<typeof migratedDatabase>,
  taskId: string,
  repositories: string[],
) {
  const specs = new SpecRepository(db);
  const submitted = specs.submit(taskId, { ...specContentExample(), repositories });
  if (!submitted.ok) throw new Error("spec not stored");
  const approved = specs.approve(taskId, 1);
  if (!approved.ok) throw new Error("spec not approved");
}

async function rejection(promise: Promise<unknown>) {
  return promise.then(
    () => {
      throw new Error("did not throw");
    },
    (err: unknown) => err,
  );
}

describe("WorktreeService.ensure", () => {
  it("creates the worktree and branch from the remote base branch, runs the bootstrap and saves it", async () => {
    const { db, project, herdr, processes, tasks, service, bootstraps, worktreePath } = setup();
    const task = insertTask(db, project.id);
    const create = vi.spyOn(herdr, "ensureWorktree");

    const res = await service.ensure(task.id, project.repositoryId);

    expect(res.created).toBe(true);
    expect(res.branch).toBe(taskBranch(task.id));
    expect(res.repositoryId).toBe(project.repositoryId);
    expect(processes.calls[0]).toEqual({
      command: "git fetch --quiet origin 'main'",
      cwd: project.localPath,
      timeoutMs: expect.any(Number),
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: res.branch,
        base: "origin/main",
        label: `${project.name} #${task.number}`,
      }),
    );
    expect(bootstraps()).toEqual([
      {
        command: "pnpm install",
        cwd: res.path,
        env: {
          LUNASQ_PROJECT_ID: project.id,
          LUNASQ_REPOSITORY: res.slug,
          LUNASQ_TASK_ID: task.id,
          LUNASQ_BRANCH: res.branch,
          LUNASQ_BASE_BRANCH: "main",
          LUNASQ_WORKTREE: res.path,
        },
        timeoutMs: expect.any(Number),
      },
    ]);
    expect(tasks.get(task.id)?.branch).toBe(res.branch);
    expect(worktreePath(task.id)).toBe(res.path);
  });

  it("links the repository into the task's directory by its slug", async () => {
    const { db, project, service } = setup();
    const task = insertTask(db, project.id);

    const res = await service.ensure(task.id, project.repositoryId);

    expect(links(service.taskDir(task.id))).toEqual({ [res.slug]: res.path });
  });

  it("two tasks of the same repo work in parallel without sharing branch or worktree", async () => {
    const { db, project, herdr, service, bootstraps, worktreePath } = setup();
    const a = insertTask(db, project.id);
    const b = insertTask(db, project.id);

    const [ra, rb] = await Promise.all([
      service.ensure(a.id, project.repositoryId),
      service.ensure(b.id, project.repositoryId),
    ]);

    expect(ra.branch).not.toBe(rb.branch);
    expect(ra.path).not.toBe(rb.path);
    expect(ra.workspaceId).not.toBe(rb.workspaceId);
    expect(
      bootstraps()
        .map((c) => c.cwd)
        .sort(),
    ).toEqual([ra.path, rb.path].sort());
    expect(worktreePath(a.id)).toBe(ra.path);
    expect(worktreePath(b.id)).toBe(rb.path);
    // A single repository workspace, with both worktrees grouped.
    const snap = await herdr.snapshot();
    expect(snap.workspaces.filter((w) => !w.linkedWorktree)).toHaveLength(1);
    expect(snap.workspaces.filter((w) => w.linkedWorktree)).toHaveLength(2);
  });

  it("repeating ensure does not duplicate worktree, workspace, bootstrap or link", async () => {
    const { db, project, herdr, service, bootstraps, projectWorkspace } = setup();
    const task = insertTask(db, project.id);

    const first = await service.ensure(task.id, project.repositoryId);
    const before = (await herdr.snapshot()).workspaces.length;
    const second = await service.ensure(task.id, project.repositoryId);

    expect(second).toEqual({ ...first, created: false });
    expect((await herdr.snapshot()).workspaces).toHaveLength(before);
    expect(await herdr.listWorktrees(await projectWorkspace())).toHaveLength(1);
    expect(bootstraps()).toHaveLength(1);
    expect(links(service.taskDir(task.id))).toEqual({ [first.slug]: first.path });
  });

  it("two concurrent ensures of the same task create a single worktree", async () => {
    const { db, project, herdr, service, bootstraps, projectWorkspace } = setup();
    const task = insertTask(db, project.id);

    const results = await Promise.all([
      service.ensure(task.id, project.repositoryId),
      service.ensure(task.id, project.repositoryId),
    ]);

    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results[0]?.path).toBe(results[1]?.path);
    expect(await herdr.listWorktrees(await projectWorkspace())).toHaveLength(1);
    expect(bootstraps()).toHaveLength(1);
  });

  it("reopens the same worktree if its workspace was closed, without running the bootstrap again", async () => {
    const { db, project, herdr, processes, service, bootstraps } = setup();
    const task = insertTask(db, project.id);
    const first = await service.ensure(task.id, project.repositoryId);
    await herdr.closeWorkspace(first.workspaceId);
    const calls = processes.calls.length;

    const again = await service.ensure(task.id, project.repositoryId);

    expect(again.created).toBe(false);
    expect(again.path).toBe(first.path);
    expect(again.branch).toBe(first.branch);
    expect(again.workspaceId).not.toBe(first.workspaceId);
    expect(processes.calls).toHaveLength(calls);
    expect(bootstraps()).toHaveLength(1);
  });

  it("if the bootstrap fails it does not save the worktree and the next ensure retries it", async () => {
    const { db, project, processes, service, bootstraps, worktreePath } = setup();
    const task = insertTask(db, project.id);
    processes.respond((c) => (isFetch(c) ? {} : { exitCode: 1, stderr: "ERR_PNPM" }));

    const err = await rejection(service.ensure(task.id, project.repositoryId));
    expect(isWorktreeError(err, "bootstrap_failed")).toBe(true);
    expect(String(err)).toContain("ERR_PNPM");
    expect(worktreePath(task.id)).toBeNull();

    processes.respond(() => ({}));
    const res = await service.ensure(task.id, project.repositoryId);
    expect(res.created).toBe(false);
    expect(bootstraps()).toHaveLength(2);
    expect(worktreePath(task.id)).toBe(res.path);
  });

  it("if the checkout changed path and the bootstrap fails, the old path is not left as ready", async () => {
    const { db, project, herdr, processes, tasks, service, worktreePath } = setup();
    const task = insertTask(db, project.id);
    const first = await service.ensure(task.id, project.repositoryId);
    // The checkout disappears outside LunasQ; the DB still has its path.
    await herdr.removeWorktree({ workspaceId: first.workspaceId });
    tasks.recordWorktree(task.id, {
      repositoryId: project.repositoryId,
      branch: first.branch,
      worktreePath: "/old/path",
    });
    processes.respond((c) => (isFetch(c) ? {} : { exitCode: 1 }));

    const err = await rejection(service.ensure(task.id, project.repositoryId));

    expect(isWorktreeError(err, "bootstrap_failed")).toBe(true);
    expect(worktreePath(task.id)).toBeNull();
  });

  it("a bootstrap that exceeds its timeout counts as a failure", async () => {
    const { db, project, processes, service } = setup();
    const task = insertTask(db, project.id);
    processes.respond((c) => (isFetch(c) ? {} : { exitCode: 137, timedOut: true }));
    const err = await rejection(service.ensure(task.id, project.repositoryId));
    expect(isWorktreeError(err, "bootstrap_failed")).toBe(true);
  });

  it("without a configured bootstrap nothing runs in the worktree", async () => {
    const { db, project, service, bootstraps, worktreePath } = setup({ bootstrap: null });
    const task = insertTask(db, project.id);
    const res = await service.ensure(task.id, project.repositoryId);
    expect(bootstraps()).toEqual([]);
    expect(worktreePath(task.id)).toBe(res.path);
  });

  it("if the base branch fetch fails it creates nothing", async () => {
    const { db, project, herdr, processes, tasks, service, projectWorkspace } = setup();
    const task = insertTask(db, project.id);
    processes.respond(() => ({ exitCode: 128, stderr: "Could not resolve host" }));

    const err = await rejection(service.ensure(task.id, project.repositoryId));

    expect(isWorktreeError(err, "base_fetch_failed")).toBe(true);
    expect(await herdr.listWorktrees(await projectWorkspace())).toEqual([]);
    expect(tasks.get(task.id)?.branch).toBeNull();
    expect(tasks.get(task.id)?.repositories).toEqual([]);
  });

  it("rejects nonexistent tasks and tasks that already released their worktree", async () => {
    const { db, project, service } = setup();
    const cancelled = insertTask(db, project.id, { state: "cancelled" });
    const merged = insertTask(db, project.id, { state: "completed", prState: "merged" });
    expect(
      isWorktreeError(
        await rejection(service.ensure(randomUUID(), project.repositoryId)),
        "task_not_found",
      ),
    ).toBe(true);
    for (const task of [cancelled, merged]) {
      expect(
        isWorktreeError(
          await rejection(service.ensure(task.id, project.repositoryId)),
          "task_released",
        ),
      ).toBe(true);
    }
  });

  it("rejects a repository that is not one of the task's project", async () => {
    const { db, project, service } = setup();
    const other = insertProject(db);
    const task = insertTask(db, project.id);
    const err = await rejection(service.ensure(task.id, other.repositoryId));
    expect(isWorktreeError(err, "repository_not_found")).toBe(true);
  });

  it("a completed task with an open PR keeps and reopens its worktree", async () => {
    const { db, project, service } = setup();
    const task = insertTask(db, project.id);
    const first = await service.ensure(task.id, project.repositoryId);
    db.$client.prepare("update tasks set state = 'completed', pr_state = 'open'").run();
    expect((await service.ensure(task.id, project.repositoryId)).path).toBe(first.path);
  });

  it("adds another repository to a multi-repo task and links it next to the first", async () => {
    const { db, project, herdr, service, repoBySlug, repoWorkspace, worktreePath } = setup({
      firstSlug: "web",
      extraRepos: ["api", "billing"],
    });
    const api = repoBySlug("api");
    const task = insertTask(db, project.id);
    const web = await service.ensure(task.id, project.repositoryId);

    const added = await service.ensure(task.id, api.id);

    expect(added).toMatchObject({ repositoryId: api.id, slug: "api", created: true });
    expect(added.branch).toBe(web.branch);
    expect(worktreePath(task.id, api.id)).toBe(added.path);
    expect(worktreePath(task.id, project.repositoryId)).toBe(web.path);
    expect(links(service.taskDir(task.id))).toEqual({ web: web.path, api: added.path });
    // Each repository has its own herdr workspace, labeled with its slug.
    expect(await herdr.listWorktrees(await repoWorkspace(api.id))).toHaveLength(1);
    expect(await herdr.listWorktrees(await repoWorkspace(repoBySlug("billing").id))).toEqual([]);
  });
});

describe("WorktreeService.ensureTask", () => {
  it("in a single-repo project, refinement gets the worktree, linked under the task's directory", async () => {
    const { db, project, herdr, service, projectWorkspace } = setup();
    const task = insertTask(db, project.id);

    const ws = await service.ensureTask(task.id, "refine");

    expect(ws.path).toBe(service.taskDir(task.id));
    expect(ws.branch).toBe(taskBranch(task.id));
    expect(ws.repositories).toHaveLength(1);
    const [repo] = ws.repositories;
    expect(repo?.repositoryId).toBe(project.repositoryId);
    expect(links(ws.path)).toEqual({ [repo?.slug ?? ""]: repo?.path });
    expect(await herdr.listWorktrees(await projectWorkspace())).toHaveLength(1);
    // The agent's workspace opens on the task's directory.
    const snap = await herdr.snapshot();
    const taskWorkspace = snap.workspaces.find((w) => w.workspaceId === ws.workspaceId);
    expect(taskWorkspace?.label).toBe(`${project.name} #${task.number} · task`);
    expect(taskWorkspace?.linkedWorktree).toBeFalsy();
  });

  it("refinement in a multi-repo project links every repository's checkout and creates no worktree", async () => {
    const { db, project, herdr, processes, tasks, service, repoBySlug, repoWorkspace } = setup({
      firstSlug: "web",
      extraRepos: ["api", "billing"],
    });
    const task = insertTask(db, project.id);

    const ws = await service.ensureTask(task.id, "refine");

    expect(ws.repositories).toEqual([]);
    expect(links(ws.path)).toEqual({
      web: project.localPath,
      api: repoBySlug("api").localPath,
      billing: repoBySlug("billing").localPath,
    });
    expect(processes.calls).toEqual([]);
    expect(tasks.get(task.id)?.repositories).toEqual([]);
    for (const slug of ["web", "api", "billing"]) {
      expect(await herdr.listWorktrees(await repoWorkspace(repoBySlug(slug).id))).toEqual([]);
    }
  });

  it("implementation creates worktrees only for the spec's repositories and links them", async () => {
    const { db, project, herdr, service, repoBySlug, repoWorkspace, worktreePath } = setup({
      firstSlug: "web",
      extraRepos: ["api", "billing"],
    });
    const task = insertTask(db, project.id, { state: "draft", subState: "running" });
    approveSpec(db, task.id, ["api", "billing"]);
    const api = repoBySlug("api");
    const billing = repoBySlug("billing");

    const ws = await service.ensureTask(task.id, "implement");

    expect(ws.repositories.map((r) => r.slug)).toEqual(["api", "billing"]);
    expect(ws.repositories.every((r) => r.created)).toBe(true);
    expect(links(ws.path)).toEqual(
      Object.fromEntries(ws.repositories.map((r) => [r.slug, r.path])),
    );
    expect(worktreePath(task.id, api.id)).not.toBeNull();
    expect(worktreePath(task.id, billing.id)).not.toBeNull();
    expect(worktreePath(task.id, project.repositoryId)).toBeNull();
    expect(await herdr.listWorktrees(await repoWorkspace(project.repositoryId))).toEqual([]);
    expect(await herdr.listWorktrees(await repoWorkspace(api.id))).toHaveLength(1);
    expect(await herdr.listWorktrees(await repoWorkspace(billing.id))).toHaveLength(1);
  });

  it("implementation also keeps the repositories the task already works in", async () => {
    const { db, project, service, repoBySlug } = setup({
      firstSlug: "web",
      extraRepos: ["api", "billing"],
    });
    const task = insertTask(db, project.id, { state: "draft", subState: "running" });
    approveSpec(db, task.id, ["api"]);
    await service.ensure(task.id, repoBySlug("billing").id);

    const ws = await service.ensureTask(task.id, "implement");

    expect(ws.repositories.map((r) => r.slug)).toEqual(["api", "billing"]);
    expect(Object.keys(links(ws.path)).sort()).toEqual(["api", "billing"]);
  });

  it("a spec that names no repositories works in all of them", async () => {
    const { db, project, service } = setup({ firstSlug: "web", extraRepos: ["api"] });
    const task = insertTask(db, project.id);

    const ws = await service.ensureTask(task.id, "implement");

    expect(ws.repositories.map((r) => r.slug)).toEqual(["web", "api"]);
    expect(Object.keys(links(ws.path)).sort()).toEqual(["api", "web"]);
  });

  it("removes the links that no longer apply and keeps anything that is not a link", async () => {
    const { db, project, service, repoBySlug } = setup({
      firstSlug: "web",
      extraRepos: ["api", "billing"],
    });
    const task = insertTask(db, project.id, { state: "draft", subState: "running" });
    const refine = await service.ensureTask(task.id, "refine");
    expect(Object.keys(links(refine.path)).sort()).toEqual(["api", "billing", "web"]);
    // Something the agent left in the task's directory.
    writeFileSync(join(refine.path, "notes.md"), "notes");
    mkdirSync(join(refine.path, "scratch"));
    approveSpec(db, task.id, ["api"]);

    const ws = await service.ensureTask(task.id, "implement");

    const [api] = ws.repositories;
    expect(api?.repositoryId).toBe(repoBySlug("api").id);
    // The api link now points at the worktree, not at the repository's checkout.
    expect(links(ws.path)).toEqual({ api: api?.path });
    expect(readdirSync(ws.path).sort()).toEqual(["api", "notes.md", "scratch"]);
  });

  it("is idempotent: repeating it changes no worktree, workspace, bootstrap or link", async () => {
    const { db, project, herdr, service, bootstraps } = setup({
      firstSlug: "web",
      extraRepos: ["api"],
    });
    const task = insertTask(db, project.id);

    const first = await service.ensureTask(task.id, "implement");
    const before = await herdr.snapshot();
    const linksBefore = links(first.path);
    const second = await service.ensureTask(task.id, "verify");

    expect(second).toEqual({
      ...first,
      repositories: first.repositories.map((r) => ({ ...r, created: false })),
    });
    expect((await herdr.snapshot()).workspaces).toHaveLength(before.workspaces.length);
    expect(links(second.path)).toEqual(linksBefore);
    expect(bootstraps()).toHaveLength(1);
  });

  it("rejects a task that already released its worktree", async () => {
    const { db, project, service } = setup();
    const task = insertTask(db, project.id, { state: "cancelled" });
    const err = await rejection(service.ensureTask(task.id, "implement"));
    expect(isWorktreeError(err, "task_released")).toBe(true);
    expect(links(service.taskDir(task.id))).toEqual({});
  });
});

describe("WorktreeService: repository workspace", () => {
  it("saves the workspace id and reuses it even if the project is renamed", async () => {
    const db = migratedDatabase();
    const project = insertProject(db);
    const herdr = new FakeHerdr();
    const workspaces = new ProjectWorkspaceRepository(db);
    const projects = new ProjectRepository(db);
    const service = new WorktreeService({
      herdr,
      processes: new FakeProcessRunner(),
      projects,
      tasks: new TaskWorktreeRepository(db),
      workspaces,
      taskWorkspacesDir: tempDir(),
    });
    const a = insertTask(db, project.id);
    await service.ensure(a.id, project.repositoryId);
    const stored = workspaces.get(project.repositoryId);
    expect(stored).not.toBeNull();

    projects.update(project.id, { name: `${project.name}-new` });
    const ensure = vi.spyOn(herdr, "ensureWorkspace");
    await service.ensure(insertTask(db, project.id).id, project.repositoryId);

    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: stored }));
    const snap = await herdr.snapshot();
    expect(snap.workspaces.filter((w) => !w.linkedWorktree)).toHaveLength(1);
    expect(workspaces.get(project.repositoryId)).toBe(stored);
  });

  it("does not adopt a stored id that now belongs to another project (herdr reuses ids)", async () => {
    const db = migratedDatabase();
    const project = insertProject(db);
    const herdr = new FakeHerdr();
    const other = await herdr.ensureWorkspace({ cwd: "/other/repo", label: "other" });
    const workspaces = new ProjectWorkspaceRepository(db);
    workspaces.record(project.repositoryId, other.workspace.workspaceId);
    const service = new WorktreeService({
      herdr,
      processes: new FakeProcessRunner(),
      projects: new ProjectRepository(db),
      tasks: new TaskWorktreeRepository(db),
      workspaces,
      taskWorkspacesDir: tempDir(),
    });

    await service.ensure(insertTask(db, project.id).id, project.repositoryId);

    expect(workspaces.get(project.repositoryId)).not.toBe(other.workspace.workspaceId);
    expect(await herdr.listWorktrees(other.workspace.workspaceId)).toEqual([]);
  });

  it("if the stored workspace no longer exists, it saves the new one", async () => {
    const db = migratedDatabase();
    const project = insertProject(db);
    const herdr = new FakeHerdr();
    const workspaces = new ProjectWorkspaceRepository(db);
    workspaces.record(project.repositoryId, "w99");
    const service = new WorktreeService({
      herdr,
      processes: new FakeProcessRunner(),
      projects: new ProjectRepository(db),
      tasks: new TaskWorktreeRepository(db),
      workspaces,
      taskWorkspacesDir: tempDir(),
    });
    await service.ensure(insertTask(db, project.id).id, project.repositoryId);
    expect(workspaces.get(project.repositoryId)).not.toBe("w99");
    expect(workspaces.get(project.repositoryId)).toMatch(/^w\d+$/);
  });
});

describe("WorktreeService.remove", () => {
  it("deletes the checkout, clears the path and keeps the branch; repeating it does nothing", async () => {
    const { db, project, herdr, tasks, service, projectWorkspace, worktreePath } = setup();
    const task = insertTask(db, project.id);
    const { branch } = await service.ensure(task.id, project.repositoryId);

    expect(await service.remove(task.id)).toEqual({ removed: true });
    expect(await herdr.listWorktrees(await projectWorkspace())).toEqual([]);
    expect(tasks.get(task.id)?.branch).toBe(branch);
    expect(worktreePath(task.id)).toBeNull();

    expect(await service.remove(task.id)).toEqual({ removed: false });
  });

  it("removes every repository's worktree, the task's workspace and the task's directory", async () => {
    const { db, project, herdr, service, repoBySlug, repoWorkspace, worktreePath } = setup({
      firstSlug: "web",
      extraRepos: ["api", "billing"],
    });
    const task = insertTask(db, project.id);
    const ws = await service.ensureTask(task.id, "implement");
    expect(ws.repositories).toHaveLength(3);

    expect(await service.remove(task.id)).toEqual({ removed: true });

    for (const slug of ["web", "api", "billing"]) {
      const repo = repoBySlug(slug);
      expect(await herdr.listWorktrees(await repoWorkspace(repo.id))).toEqual([]);
      expect(worktreePath(task.id, repo.id)).toBeNull();
    }
    const snap = await herdr.snapshot();
    expect(snap.workspaces.map((w) => w.workspaceId)).not.toContain(ws.workspaceId);
    await expect(lstat(ws.path)).rejects.toThrow();

    expect(await service.remove(task.id)).toEqual({ removed: false });
  });

  it("drops the untracked evidence copy of the repositories without a PR, never of the others", async () => {
    const { db, project, service, tasks, repoBySlug } = setup({
      firstSlug: "web",
      extraRepos: ["api"],
    });
    const task = insertTask(db, project.id);
    await service.ensureTask(task.id, "implement");
    // Real folders standing in for the two worktrees, each with its copy of the evidence.
    const copies = new Map<string, string>();
    for (const slug of ["web", "api"]) {
      const folder = tempDir();
      const file = join(folder, evidencePath(task.id));
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "# evidence\n");
      tasks.recordWorktree(task.id, {
        repositoryId: repoBySlug(slug).id,
        branch: taskBranch(task.id),
        worktreePath: folder,
      });
      copies.set(slug, file);
    }
    new TaskPrRepository(db).recordPrOpened(task.id, repoBySlug("web").id, "https://x/pull/1");

    // Not forced, as for a merged task: herdr refuses untracked files, so the copy in api would
    // leak its worktree.
    await service.remove(task.id);

    expect(existsSync(copies.get("api") ?? "")).toBe(false);
    expect(existsSync(copies.get("web") ?? "")).toBe(true);
  });

  it("removes a worktree whose bootstrap failed, which has no task_repositories row", async () => {
    const { db, project, herdr, processes, service, projectWorkspace } = setup();
    const task = insertTask(db, project.id);
    processes.respond((c) => (isFetch(c) ? {} : { exitCode: 1, stderr: "ERR_PNPM" }));
    await rejection(service.ensure(task.id, project.repositoryId));
    expect(await herdr.listWorktrees(await projectWorkspace())).toHaveLength(1);

    expect(await service.remove(task.id)).toEqual({ removed: true });
    expect(await herdr.listWorktrees(await projectWorkspace())).toEqual([]);
  });

  it("removes a worktree whose workspace was closed", async () => {
    const { db, project, herdr, service, projectWorkspace } = setup();
    const task = insertTask(db, project.id);
    const { workspaceId } = await service.ensure(task.id, project.repositoryId);
    await herdr.closeWorkspace(workspaceId);

    expect(await service.remove(task.id)).toEqual({ removed: true });
    expect(await herdr.listWorktrees(await projectWorkspace())).toEqual([]);
  });

  it("with uncommitted changes it requires force", async () => {
    const { db, project, herdr, service, worktreePath } = setup();
    const task = insertTask(db, project.id);
    const { path } = await service.ensure(task.id, project.repositoryId);
    herdr.setWorktreeDirty(path);

    const err = await rejection(service.remove(task.id));
    expect(isWorktreeError(err, "dirty_worktree")).toBe(true);
    expect(worktreePath(task.id)).toBe(path);

    expect(await service.remove(task.id, { force: true })).toEqual({ removed: true });
  });

  it("does not wait for another task's ensure, but does for the same task's", async () => {
    const { db, project, processes, service } = setup();
    const task = insertTask(db, project.id);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    processes.respond(async (c) => {
      if (!isFetch(c)) await gate;
      return {};
    });
    const ensuring = service.ensure(task.id, project.repositoryId);
    const removing = service.remove(task.id);
    release();
    await ensuring;
    // remove ran after the ensure: it found the worktree and deleted it.
    expect(await removing).toEqual({ removed: true });
  });
});

describe("WorktreeService: orphans", () => {
  async function scenario() {
    const s = setup({ bootstrap: null });
    const { db, project, herdr, service, projectWorkspace } = s;
    const active = insertTask(db, project.id);
    const openPr = insertTask(db, project.id);
    const cancelled = insertTask(db, project.id);
    const merged = insertTask(db, project.id);
    for (const t of [active, openPr, cancelled, merged]) {
      await service.ensure(t.id, project.repositoryId);
    }
    db.$client
      .prepare("update tasks set state = 'completed', pr_state = 'open' where id = ?")
      .run(openPr.id);
    db.$client.prepare("update tasks set state = 'cancelled' where id = ?").run(cancelled.id);
    db.$client
      .prepare("update tasks set state = 'completed', pr_state = 'merged' where id = ?")
      .run(merged.id);
    const workspaceId = await projectWorkspace();
    const gone = randomUUID();
    await herdr.ensureWorktree({ workspaceId, branch: taskBranch(gone), base: "main" });
    await herdr.ensureWorktree({ workspaceId, branch: "feature/foreign", base: "main" });
    return { ...s, active, openPr, cancelled, merged, gone, workspaceId };
  }

  it("detects worktrees without an active task and does not touch foreign ones", async () => {
    const { project, service, cancelled, merged, gone } = await scenario();
    const orphans = await service.findOrphans(project.id);
    expect(orphans.map((o) => [o.taskId, o.reason]).sort()).toEqual(
      [
        [cancelled.id, "task_released"],
        [merged.id, "task_released"],
        [gone, "task_not_found"],
      ].sort(),
    );
    expect(orphans.every((o) => o.repository.id === project.repositoryId)).toBe(true);
  });

  it("cleanupOrphans removes them, clears the path and repeating it does nothing", async () => {
    const { project, herdr, service, active, openPr, cancelled, workspaceId, worktreePath } =
      await scenario();

    const first = await service.cleanupOrphans(project.id);
    expect(first.removed).toHaveLength(3);
    expect(first.failed).toEqual([]);
    const left = (await herdr.listWorktrees(workspaceId)).map((w) => w.branch).sort();
    expect(left).toEqual([taskBranch(active.id), taskBranch(openPr.id), "feature/foreign"].sort());
    expect(worktreePath(cancelled.id)).toBeNull();

    expect(await service.cleanupOrphans(project.id)).toEqual({ removed: [], failed: [] });
  });

  it("a dirty orphan of a canceled task is removed with force", async () => {
    const { project, herdr, service, cancelled, workspaceId, worktreePath } = await scenario();
    const dirty = (await herdr.listWorktrees(workspaceId)).find(
      (w) => w.branch === taskBranch(cancelled.id),
    );
    herdr.setWorktreeDirty(dirty?.path ?? "");

    const res = await service.cleanupOrphans(project.id);

    expect(res.failed).toEqual([]);
    expect(res.removed.map((r) => r.taskId)).toContain(cancelled.id);
    expect((await herdr.listWorktrees(workspaceId)).map((w) => w.branch)).not.toContain(
      taskBranch(cancelled.id),
    );
    expect(worktreePath(cancelled.id)).toBeNull();
    expect(herdr.branches(project.localPath)).toContain(taskBranch(cancelled.id));
  });

  it("cleanupOrphans leaves alone the tasks that `skip` names", async () => {
    const { project, herdr, service, cancelled, workspaceId } = await scenario();

    const res = await service.cleanupOrphans(project.id, { skip: (id) => id === cancelled.id });

    expect(res.removed.map((r) => r.taskId)).not.toContain(cancelled.id);
    expect((await herdr.listWorktrees(workspaceId)).map((w) => w.branch)).toContain(
      taskBranch(cancelled.id),
    );
  });

  it("a dirty orphan of a merged task or of a task that does not exist is reported and not deleted", async () => {
    const { project, herdr, service, merged, gone, workspaceId } = await scenario();
    const worktrees = await herdr.listWorktrees(workspaceId);
    const mergedPath = worktrees.find((w) => w.branch === taskBranch(merged.id))?.path ?? "";
    const gonePath = worktrees.find((w) => w.branch === taskBranch(gone))?.path ?? "";
    herdr.setWorktreeDirty(mergedPath);
    herdr.setWorktreeDirty(gonePath);

    const res = await service.cleanupOrphans(project.id);

    expect(res.failed.map((f) => [f.taskId, f.code]).sort()).toEqual(
      [
        [merged.id, "dirty_worktree"],
        [gone, "dirty_worktree"],
      ].sort(),
    );
    const left = (await herdr.listWorktrees(workspaceId)).map((w) => w.branch);
    expect(left).toContain(taskBranch(merged.id));
    expect(left).toContain(taskBranch(gone));
  });

  it("does not treat an active task's worktree from another project of the same repo as an orphan", async () => {
    const { db, project, herdr, service, workspaceId } = await scenario();
    const other = insertProject(db);
    const foreign = insertTask(db, other.id);
    await herdr.ensureWorktree({ workspaceId, branch: taskBranch(foreign.id), base: "main" });
    const orphans = await service.findOrphans(project.id);
    expect(orphans.map((o) => o.taskId)).not.toContain(foreign.id);
  });

  it("looks for orphans in every repository of the project", async () => {
    const { db, project, service, repoBySlug, worktreePath } = setup({
      bootstrap: null,
      firstSlug: "web",
      extraRepos: ["api"],
    });
    const task = insertTask(db, project.id);
    await service.ensureTask(task.id, "implement");
    db.$client.prepare("update tasks set state = 'cancelled' where id = ?").run(task.id);

    const orphans = await service.findOrphans(project.id);
    expect(orphans.map((o) => o.repository.slug).sort()).toEqual(["api", "web"]);

    const res = await service.cleanupOrphans(project.id);
    expect(res.removed).toHaveLength(2);
    expect(worktreePath(task.id, project.repositoryId)).toBeNull();
    expect(worktreePath(task.id, repoBySlug("api").id)).toBeNull();
  });

  it("findOrphans of a nonexistent project fails with project_not_found", async () => {
    const { service } = setup();
    const err = await rejection(service.findOrphans(randomUUID()));
    expect(isWorktreeError(err, "project_not_found")).toBe(true);
  });
});
