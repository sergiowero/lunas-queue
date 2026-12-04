// Lifecycle of a task's worktrees (docs/design.md §Worktree lifecycle,
// docs/decisions/0012-ciclo-de-vida-worktrees.md, docs/decisions/multi-repo-projects.md). A task has
// one branch and one worktree in each repository it works in, from the first dispatch that needs it
// until the merge. The agent works in the task's directory: one folder per repository, a symbolic
// link named by its slug. The DB is the truth: a worktree path is saved only when the worktree is
// ready, so a bootstrap that failed is retried on the next `ensure`.
import { lstat, mkdir, readdir, readlink, rm, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type HerdrAdapter, isHerdrError, type ProcessRunner } from "@lunasq/adapters";
import {
  findOrphanWorktrees,
  type OrphanReason,
  type ProjectConfigReader,
  type ProjectWorkspaceStore,
  type TaskWorktreeRecord,
  type TaskWorktreeStore,
  taskBranch,
  taskRepositoryIds,
  worktreeForceRemovable,
  worktreeReleased,
} from "@lunasq/domain";
import { evidencePath, type Project, type ProjectRepository, taskLabel } from "@lunasq/schemas";
import { KeyedLock } from "./keyed-lock.ts";

export const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 30 * 60_000;
const FETCH_TIMEOUT_MS = 5 * 60_000;
/** How much of a failed command's output goes into the error message. */
const OUTPUT_IN_ERROR = 2_000;

export type WorktreeErrorCode =
  | "task_not_found"
  | "project_not_found"
  | "repository_not_found"
  | "task_released"
  | "base_fetch_failed"
  | "bootstrap_failed"
  | "dirty_worktree";

export class WorktreeError extends Error {
  readonly code: WorktreeErrorCode;

  constructor(code: WorktreeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorktreeError";
    this.code = code;
  }
}

export function isWorktreeError(err: unknown, code?: WorktreeErrorCode): err is WorktreeError {
  return err instanceof WorktreeError && (code === undefined || err.code === code);
}

/** The phase whose agent is about to work: it decides which repositories get a worktree. */
export type WorktreePhase = "refine" | "implement" | "verify" | "deliver";

export interface WorktreeServiceDeps {
  herdr: HerdrAdapter;
  processes: ProcessRunner;
  projects: ProjectConfigReader;
  tasks: TaskWorktreeStore;
  /** herdr workspace id per repository; without it, herdr finds it by label. */
  workspaces?: ProjectWorkspaceStore;
  /** Where each task's directory is created (`<dir>/<taskId>`). */
  taskWorkspacesDir: string;
  bootstrapTimeoutMs?: number;
}

/** The worktree of one repository of the task. */
export interface EnsuredWorktree {
  repositoryId: string;
  slug: string;
  branch: string;
  path: string;
  /** herdr workspace that opens the worktree; changes if it was closed and reopened. */
  workspaceId: string;
  rootPaneId: string;
  /** true only the time the checkout was created. */
  created: boolean;
}

/** The task's directory, where its agents work, with the worktrees ensured for the phase. */
export interface EnsuredTaskWorkspace {
  /** `<taskWorkspacesDir>/<taskId>`: one folder per repository, named by its slug. */
  path: string;
  branch: string;
  /** herdr workspace of the task's directory; the agent's pane opens there. */
  workspaceId: string;
  rootPaneId: string;
  /** Repositories with a worktree of the task, in the project's order. */
  repositories: EnsuredWorktree[];
}

export interface OrphanCleanup {
  removed: { taskId: string; path: string; reason: OrphanReason }[];
  failed: { taskId: string; path: string; code: string; message: string }[];
}

/** Single quote for `sh -c`. */
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const tail = (text: string) => text.slice(-OUTPUT_IN_ERROR).trim();

export class WorktreeService {
  private readonly herdr: HerdrAdapter;
  private readonly processes: ProcessRunner;
  private readonly projects: ProjectConfigReader;
  private readonly tasks: TaskWorktreeStore;
  private readonly workspaces: ProjectWorkspaceStore | undefined;
  private readonly taskWorkspacesDir: string;
  private readonly bootstrapTimeoutMs: number;
  /** Serializes the operations of the same task; different tasks run in parallel. */
  private readonly locks = new KeyedLock();
  /**
   * Serializes per repository what touches the repo and herdr (workspace, fetch, create, remove):
   * herdr does not create the workspace atomically and git locks refs and config. The bootstrap stays
   * outside. It is always taken inside the task's lock, never the other way around.
   */
  private readonly repoLocks = new KeyedLock();

  constructor(deps: WorktreeServiceDeps) {
    this.herdr = deps.herdr;
    this.processes = deps.processes;
    this.projects = deps.projects;
    this.tasks = deps.tasks;
    this.workspaces = deps.workspaces;
    this.taskWorkspacesDir = deps.taskWorkspacesDir;
    this.bootstrapTimeoutMs = deps.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;
  }

  /** The task's directory, whether it exists or not. */
  taskDir(taskId: string): string {
    return join(this.taskWorkspacesDir, taskId);
  }

  /**
   * Ensures the checkout of one repository of the task: creates it from the base branch the first
   * time and reopens it afterwards. Idempotent; runs the bootstrap while the worktree is not recorded
   * as ready in the DB. Adds the repository to the task and links it into the task's directory.
   */
  ensure(taskId: string, repositoryId: string): Promise<EnsuredWorktree> {
    return this.locks.run(taskId, async () => {
      const { task, project } = this.load(taskId);
      const repo = this.repository(project, repositoryId);
      const ensured = await this.ensureLocked(task, project, repo);
      await this.link(taskId, repo.slug, ensured.path);
      return ensured;
    });
  }

  /**
   * Ensures the task's directory for the agent of `phase`: the worktrees of the repositories it
   * works in (taskRepositoryIds) and, in refinement, a link to the checkout of every other repository
   * of the project so the refiner can read them all. Links that no longer apply are removed.
   */
  ensureTask(taskId: string, phase: WorktreePhase): Promise<EnsuredTaskWorkspace> {
    return this.locks.run(taskId, async () => {
      const { task, project } = this.load(taskId);
      const ids = taskRepositoryIds(task, project.repositories, phase);
      const repositories: EnsuredWorktree[] = [];
      for (const id of ids) {
        repositories.push(await this.ensureLocked(task, project, this.repository(project, id)));
      }
      const links = new Map(repositories.map((r) => [r.slug, r.path]));
      if (phase === "refine") {
        for (const repo of project.repositories) {
          if (!links.has(repo.slug)) links.set(repo.slug, repo.localPath);
        }
      }
      const path = await this.syncLinks(taskId, links);
      const { workspace, rootPaneId } = await this.herdr.ensureWorkspace({
        cwd: path,
        label: taskWorkspaceLabel(project, task),
      });
      return {
        path,
        branch: task.branch ?? taskBranch(taskId),
        workspaceId: workspace.workspaceId,
        rootPaneId,
        repositories,
      };
    });
  }

  /**
   * Deletes the task's checkouts (not the branch), closes their workspaces and removes the task's
   * directory. Idempotent. With uncommitted changes it fails with `dirty_worktree` unless `force`; the
   * repositories already removed stay removed.
   */
  remove(taskId: string, opts: { force?: boolean } = {}): Promise<{ removed: boolean }> {
    return this.locks.run(taskId, async () => {
      const { task, project } = this.load(taskId, { allowReleased: true });
      const branch = task.branch ?? taskBranch(taskId);
      let removed = false;
      const recorded = new Set(task.repositories.map((r) => r.repositoryId));
      // The evidence file is written in every worktree but only committed where a PR carries it:
      // in the others it is an untracked copy that would make the removal fail as dirty forever.
      if (task.repositories.some((r) => r.prUrl !== null)) {
        for (const row of task.repositories) {
          if (row.prUrl !== null || row.worktreePath === null) continue;
          await rm(join(row.worktreePath, evidencePath(taskId)), { force: true });
        }
      }
      // Every repository, not only the recorded ones: a worktree whose bootstrap failed exists
      // without a task_repositories row.
      for (const repo of project.repositories) {
        if (await this.removeBranch(project, repo, branch, opts.force)) removed = true;
        if (recorded.has(repo.id)) this.tasks.clearWorktreePath(taskId, repo.id);
      }
      await this.closeTaskWorkspace(project, task);
      await rm(this.taskDir(taskId), { recursive: true, force: true });
      return { removed };
    });
  }

  /**
   * LunasQ worktrees of the project's repositories whose task does not exist or already released
   * them. The task is looked up in all projects: two projects can share a repo.
   */
  async findOrphans(projectId: string) {
    const project = this.project(projectId);
    const orphans = [];
    for (const repo of project.repositories) {
      const worktrees = await this.repoLocks.run(repo.id, async () =>
        this.herdr.listWorktrees(await this.repositoryWorkspace(project, repo)),
      );
      for (const orphan of findOrphanWorktrees(
        worktrees,
        (id) => this.tasks.get(id) ?? undefined,
      )) {
        orphans.push({ ...orphan, repository: repo });
      }
    }
    return orphans;
  }

  /**
   * Removes the orphans. Those of canceled tasks are forced (their uncommitted changes are discarded,
   * the branch is kept); any other orphan with uncommitted changes is left in `failed` for a human to
   * decide. `skip` leaves a task's orphan alone for now. A failure does not stop the others.
   */
  async cleanupOrphans(
    projectId: string,
    opts: { skip?: (taskId: string) => boolean } = {},
  ): Promise<OrphanCleanup> {
    const project = this.project(projectId);
    const result: OrphanCleanup = { removed: [], failed: [] };
    for (const orphan of await this.findOrphans(projectId)) {
      const { taskId, reason, worktree, repository } = orphan;
      // E.g. a task whose agent is still stopping: its worktree waits for another pass.
      if (opts.skip?.(taskId)) continue;
      try {
        await this.locks.run(taskId, async () => {
          // Revalidated under the lock: the task may have changed since it was listed.
          const task = this.tasks.get(taskId);
          if (task && !worktreeReleased(task)) return;
          // Only a canceled task's worktree is forced; merged, Result and unknown-task orphans are not.
          const force = task ? worktreeForceRemovable(task) : false;
          const branch = worktree.branch ?? taskBranch(taskId);
          if (!(await this.removeBranch(project, repository, branch, force))) return;
          if (task) this.tasks.clearWorktreePath(taskId, repository.id);
          result.removed.push({ taskId, path: worktree.path, reason });
        });
      } catch (err) {
        const code = isWorktreeError(err) || isHerdrError(err) ? err.code : "internal";
        const message = err instanceof Error ? err.message : String(err);
        result.failed.push({ taskId, path: worktree.path, code, message });
      }
    }
    return result;
  }

  private load(
    taskId: string,
    opts: { allowReleased?: boolean } = {},
  ): { task: TaskWorktreeRecord; project: Project } {
    const task = this.tasks.get(taskId);
    if (!task) throw new WorktreeError("task_not_found", `task ${taskId} does not exist`);
    if (!opts.allowReleased && worktreeReleased(task)) {
      throw new WorktreeError("task_released", `task ${taskId} already released its worktree`);
    }
    return { task, project: this.project(task.projectId) };
  }

  private async ensureLocked(
    task: TaskWorktreeRecord,
    project: Project,
    repo: ProjectRepository,
  ): Promise<EnsuredWorktree> {
    const branch = task.branch ?? taskBranch(task.id);
    const { worktree, created } = await this.repoLocks.run(repo.id, async () => {
      const workspaceId = await this.repositoryWorkspace(project, repo);
      const existing = (await this.herdr.listWorktrees(workspaceId)).some(
        (w) => w.branch === branch,
      );
      // Only on creation: the remote base branch already carries the dependencies' merge.
      const base = existing ? repo.baseBranch : await this.fetchBase(repo);
      return this.herdr.ensureWorktree({
        workspaceId,
        branch,
        base,
        label: `${repositoryLabel(project, repo)} ${taskLabel(task.number)}`,
      });
    });

    const stored = task.repositories.find((r) => r.repositoryId === repo.id)?.worktreePath ?? null;
    if (created || stored !== worktree.path) {
      // A stored path that no longer matches cannot keep being recorded as ready.
      if (stored !== null) this.tasks.clearWorktreePath(task.id, repo.id);
      await this.bootstrap(project, repo, task.id, branch, worktree.path);
    }
    this.tasks.recordWorktree(task.id, {
      repositoryId: repo.id,
      branch,
      worktreePath: worktree.path,
    });
    return {
      repositoryId: repo.id,
      slug: repo.slug,
      branch,
      path: worktree.path,
      workspaceId: worktree.workspaceId,
      rootPaneId: worktree.rootPaneId,
      created,
    };
  }

  /**
   * Leaves the task's directory with exactly `links` (slug → target). Only symbolic links are
   * touched: anything else in the directory is never deleted.
   */
  private async syncLinks(taskId: string, links: Map<string, string>): Promise<string> {
    const dir = this.taskDir(taskId);
    await mkdir(dir, { recursive: true });
    for (const name of await readdir(dir)) {
      if (links.has(name)) continue;
      const path = join(dir, name);
      if ((await lstat(path)).isSymbolicLink()) await unlink(path);
    }
    for (const [slug, target] of links) await this.link(taskId, slug, target);
    return dir;
  }

  /** Points `<taskDir>/<slug>` at `target`; replaces a link that points elsewhere. */
  private async link(taskId: string, slug: string, target: string): Promise<void> {
    const dir = this.taskDir(taskId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, slug);
    const current = await lstat(path).catch(() => null);
    if (current) {
      if (!current.isSymbolicLink()) {
        throw new Error(`${path} exists and is not a link to a repository`);
      }
      if ((await readlink(path)) === target) return;
      await unlink(path);
    }
    await symlink(target, path, "dir");
  }

  private async closeTaskWorkspace(project: Project, task: TaskWorktreeRecord): Promise<void> {
    const label = taskWorkspaceLabel(project, task);
    const snap = await this.herdr.snapshot();
    for (const workspace of snap.workspaces) {
      if (workspace.label === label && !workspace.linkedWorktree) {
        await this.herdr.closeWorkspace(workspace.workspaceId);
      }
    }
  }

  private project(projectId: string): Project {
    const project = this.projects.get(projectId);
    if (!project)
      throw new WorktreeError("project_not_found", `project ${projectId} does not exist`);
    return project;
  }

  private repository(project: Project, repositoryId: string): ProjectRepository {
    const repo = project.repositories.find((r) => r.id === repositoryId);
    if (!repo) {
      throw new WorktreeError(
        "repository_not_found",
        `repository ${repositoryId} is not one of ${project.name}'s`,
      );
    }
    return repo;
  }

  /**
   * The repository's workspace: the stored id if it is still this repository's; otherwise by label
   * or a new one. herdr reuses ids after restarting, so the stored one is only accepted if it is a
   * main workspace (not a worktree) with the repository's label or a pane in its checkout.
   */
  private async repositoryWorkspace(project: Project, repo: ProjectRepository): Promise<string> {
    const label = repositoryLabel(project, repo);
    const stored = await this.storedWorkspace(repo, label);
    const { workspace } = await this.herdr.ensureWorkspace({
      cwd: repo.localPath,
      label,
      ...(stored !== undefined && { workspaceId: stored }),
    });
    if (workspace.workspaceId !== stored) this.workspaces?.record(repo.id, workspace.workspaceId);
    return workspace.workspaceId;
  }

  private async storedWorkspace(repo: ProjectRepository, label: string) {
    const id = this.workspaces?.get(repo.id);
    if (!id) return undefined;
    const snap = await this.herdr.snapshot();
    const workspace = snap.workspaces.find((w) => w.workspaceId === id);
    if (!workspace || workspace.linkedWorktree) return undefined;
    const inCheckout = snap.panes.some((p) => p.workspaceId === id && p.cwd === repo.localPath);
    return workspace.label === label || inCheckout ? id : undefined;
  }

  private async fetchBase(repo: ProjectRepository): Promise<string> {
    const res = await this.processes.run({
      command: `git fetch --quiet origin ${shellQuote(repo.baseBranch)}`,
      cwd: repo.localPath,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new WorktreeError(
        "base_fetch_failed",
        `git fetch origin ${repo.baseBranch} in ${repo.slug} failed (exit ${res.exitCode}): ${tail(res.stderr)}`,
      );
    }
    return `origin/${repo.baseBranch}`;
  }

  private async bootstrap(
    project: Project,
    repo: ProjectRepository,
    taskId: string,
    branch: string,
    path: string,
  ) {
    if (!repo.bootstrap) return;
    const res = await this.processes.run({
      command: repo.bootstrap,
      cwd: path,
      env: {
        LUNASQ_PROJECT_ID: project.id,
        LUNASQ_REPOSITORY: repo.slug,
        LUNASQ_TASK_ID: taskId,
        LUNASQ_BRANCH: branch,
        LUNASQ_BASE_BRANCH: repo.baseBranch,
        LUNASQ_WORKTREE: path,
      },
      timeoutMs: this.bootstrapTimeoutMs,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      const why = res.timedOut
        ? `timeout de ${this.bootstrapTimeoutMs} ms`
        : `exit ${res.exitCode}`;
      throw new WorktreeError(
        "bootstrap_failed",
        `bootstrap of ${taskId} in ${repo.slug} failed (${why}): ${tail(res.stderr) || tail(res.stdout)}`,
      );
    }
  }

  /**
   * Removes the worktree of `branch` according to a fresh `worktree list`; false if there was none. `worktree
   * remove` needs the worktree's workspace: if it is closed it reopens it, and if the remove fails
   * it closes it again.
   */
  private removeBranch(
    project: Project,
    repo: ProjectRepository,
    branch: string,
    force: boolean | undefined,
  ) {
    return this.repoLocks.run(repo.id, async () => {
      const repositoryWorkspaceId = await this.repositoryWorkspace(project, repo);
      const entry = (await this.herdr.listWorktrees(repositoryWorkspaceId)).find(
        (w) => w.branch === branch,
      );
      if (!entry) return false;
      let workspaceId = entry.workspaceId;
      const reopened = workspaceId === undefined;
      if (workspaceId === undefined) {
        const opened = await this.herdr.ensureWorktree({
          workspaceId: repositoryWorkspaceId,
          branch,
          base: repo.baseBranch,
        });
        workspaceId = opened.worktree.workspaceId;
      }
      try {
        await this.herdr.removeWorktree({ workspaceId, ...(force && { force }) });
      } catch (err) {
        if (reopened) await this.herdr.closeWorkspace(workspaceId);
        if (isHerdrError(err, "dirty_worktree_requires_force")) {
          throw new WorktreeError("dirty_worktree", `${entry.path} has uncommitted changes`, {
            cause: err,
          });
        }
        throw err;
      }
      return true;
    });
  }
}

/** herdr label of a repository's workspace: the project's name, plus the slug when it has several. */
function repositoryLabel(project: Project, repo: ProjectRepository): string {
  return project.repositories.length === 1 ? project.name : `${project.name} · ${repo.slug}`;
}

/** herdr label of the workspace of a task's directory. */
function taskWorkspaceLabel(project: Project, task: { number: number }): string {
  return `${project.name} ${taskLabel(task.number)} · task`;
}
