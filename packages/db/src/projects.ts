// Projects repository: validates with the @lunasq/schemas schemas what enters and what leaves
// the JSON columns, and implements the domain read port (ADR 0008).
import type { ProjectConfigReader } from "@lunasq/domain";
import {
  type Phase,
  PROJECT_UPDATED,
  Project,
  ProjectCreate,
  ProjectUpdate,
  ProjectUpdatedPayload,
} from "@lunasq/schemas";
import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import { agentProfileExists } from "./agent-profiles.ts";
import type { LunasqDatabase } from "./client.ts";
import { appendEvent } from "./event-log.ts";
import { projectRepositories, projects, taskRepositories, tasks } from "./schema.ts";

export type ProjectRepositoryErrorCode =
  | "conflict"
  | "has_tasks"
  | "invalid_row"
  | "profile_not_found"
  // An update names a repository id that is not one of the project's.
  | "repository_not_found"
  // An update removes a repository that tasks still work in.
  | "repository_in_use";

export class ProjectRepositoryError extends Error {
  readonly code: ProjectRepositoryErrorCode;
  readonly field: "name" | "localPath" | undefined;
  /** With `profile_not_found`: the phases that reference a profile that does not exist. */
  readonly phases: Phase[];

  constructor(
    code: ProjectRepositoryErrorCode,
    message: string,
    field?: "name" | "localPath",
    options?: ErrorOptions & { phases?: Phase[] },
  ) {
    super(message, options);
    this.code = code;
    this.field = field;
    this.phases = options?.phases ?? [];
    this.name = "ProjectRepositoryError";
  }
}

type Tx = Pick<LunasqDatabase, "select">;
type TxWrite = Parameters<Parameters<LunasqDatabase["transaction"]>[0]>[0];

/** Rejects phases that reference an agent profile that does not exist (nothing is written). */
function assertProfilesExist(db: Tx, selected: Partial<Record<Phase, string | null | undefined>>) {
  const missing = (Object.entries(selected) as [Phase, string | null | undefined][]).filter(
    ([, id]) => typeof id === "string" && !agentProfileExists(db, id),
  );
  if (missing.length === 0) return;
  throw new ProjectRepositoryError(
    "profile_not_found",
    `the agent profile of ${missing.map(([phase]) => phase).join(", ")} does not exist`,
    undefined,
    { phases: missing.map(([phase]) => phase) },
  );
}

type Row = typeof projects.$inferSelect;
type RepositoryRow = typeof projectRepositories.$inferSelect;

const UNIQUE_COLUMNS = {
  "projects.name": "name",
  "project_repositories.local_path": "localPath",
} as const;

function sqliteCode(error: unknown): string | undefined {
  for (let e = error; e instanceof Error; e = e.cause) {
    if ("code" in e && typeof e.code === "string" && e.code.startsWith("SQLITE_")) return e.code;
  }
  return undefined;
}

function sqliteMessage(error: unknown): string {
  for (let e = error; e instanceof Error; e = e.cause) {
    if ("code" in e) return e.message;
  }
  return String(error);
}

/** Translates SQLite constraint violations into repository errors. */
function translate(error: unknown): never {
  const code = sqliteCode(error);
  if (code === "SQLITE_CONSTRAINT_UNIQUE") {
    const message = sqliteMessage(error);
    for (const [column, field] of Object.entries(UNIQUE_COLUMNS)) {
      if (message.includes(column)) {
        throw new ProjectRepositoryError(
          "conflict",
          `a project with that ${field} already exists`,
          field,
          {
            cause: error,
          },
        );
      }
    }
  }
  // ON DELETE RESTRICT fails with SQLITE_CONSTRAINT_TRIGGER, not with _FOREIGNKEY.
  if (code?.startsWith("SQLITE_CONSTRAINT") && /FOREIGN KEY/.test(sqliteMessage(error))) {
    throw new ProjectRepositoryError("has_tasks", "the project has tasks", undefined, {
      cause: error,
    });
  }
  throw error;
}

function toRepository(row: RepositoryRow) {
  // The herdr workspace is not configuration: the dispatcher stores it (ProjectWorkspaceRepository).
  return {
    id: row.id,
    slug: row.slug,
    provider: row.provider,
    remote: row.remote,
    baseBranch: row.baseBranch,
    localPath: row.localPath,
    testCommand: row.testCommand,
    bootstrap: row.bootstrap,
  };
}

/** Repositories of the given projects, in their order, grouped by project. */
function repositoriesOf(db: Tx, projectIds: string[]): Map<string, RepositoryRow[]> {
  const byProject = new Map<string, RepositoryRow[]>();
  if (projectIds.length === 0) return byProject;
  const rows = db
    .select()
    .from(projectRepositories)
    .where(inArray(projectRepositories.projectId, projectIds))
    .orderBy(asc(projectRepositories.position))
    .all();
  for (const row of rows) {
    const list = byProject.get(row.projectId) ?? [];
    list.push(row);
    byProject.set(row.projectId, list);
  }
  return byProject;
}

type RepositoryValues = ReturnType<typeof ProjectCreate.parse>["repositories"];

/**
 * Leaves the project with exactly `repos`, in that order: updates the ones with id, inserts the
 * others and deletes the missing ones. A repository that tasks still use is not deleted.
 */
function writeRepositories(tx: TxWrite, projectId: string, repos: RepositoryValues): void {
  const slugs = new Map(
    tx
      .select({ id: projectRepositories.id, slug: projectRepositories.slug })
      .from(projectRepositories)
      .where(eq(projectRepositories.projectId, projectId))
      .all()
      .map((r) => [r.id, r.slug]),
  );
  const current = new Set(slugs.keys());
  const unknown = repos.find((repo) => repo.id !== undefined && !current.has(repo.id));
  if (unknown) {
    throw new ProjectRepositoryError(
      "repository_not_found",
      `repository ${unknown.id} is not one of the project's`,
    );
  }
  const kept = repos.flatMap((repo) => (repo.id === undefined ? [] : [repo.id]));
  // Specs, gate events and the task folders name repositories by slug: a rename is only safe
  // when no task of the project is still alive.
  const renamed = repos.find((repo) => repo.id !== undefined && slugs.get(repo.id) !== repo.slug);
  if (renamed) {
    const live = tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.projectId, projectId), notInArray(tasks.state, ["completed", "cancelled"])),
      )
      .limit(1)
      .get();
    if (live) {
      throw new ProjectRepositoryError(
        "repository_in_use",
        `the slug of ${slugs.get(renamed.id as string)} cannot change while tasks of the project are in progress`,
      );
    }
  }
  const removed = [...current].filter((id) => !kept.includes(id));
  if (removed.length > 0) {
    const used = tx
      .select({ id: taskRepositories.repositoryId })
      .from(taskRepositories)
      .where(inArray(taskRepositories.repositoryId, removed))
      .limit(1)
      .get();
    if (used) {
      throw new ProjectRepositoryError(
        "repository_in_use",
        "a repository that tasks work in cannot be removed",
      );
    }
    tx.delete(projectRepositories)
      .where(
        and(eq(projectRepositories.projectId, projectId), notInArray(projectRepositories.id, kept)),
      )
      .run();
  }
  // Two passes on the kept ones: first out of the way of the unique (project, slug) and local_path, so
  // swapping two slugs or paths does not collide with itself.
  for (const id of kept) {
    tx.update(projectRepositories)
      .set({ slug: `~${id}`, localPath: `~${id}` })
      .where(eq(projectRepositories.id, id))
      .run();
  }
  repos.forEach((repo, position) => {
    const values = {
      slug: repo.slug,
      provider: repo.provider,
      remote: repo.remote,
      baseBranch: repo.baseBranch,
      localPath: repo.localPath,
      testCommand: repo.testCommand ?? null,
      bootstrap: repo.bootstrap ?? null,
      position,
    };
    if (repo.id === undefined) {
      tx.insert(projectRepositories)
        .values({ ...values, projectId })
        .run();
    } else {
      tx.update(projectRepositories).set(values).where(eq(projectRepositories.id, repo.id)).run();
    }
  });
}

function toProject(row: Row, repositories: RepositoryRow[]): Project {
  const result = Project.safeParse({ ...row, repositories: repositories.map(toRepository) });
  if (!result.success) {
    throw new ProjectRepositoryError(
      "invalid_row",
      `invalid configuration in ${row.id}`,
      undefined,
      {
        cause: result.error,
      },
    );
  }
  return result.data;
}

export class ProjectRepository implements ProjectConfigReader {
  private readonly db: LunasqDatabase;

  constructor(db: LunasqDatabase) {
    this.db = db;
  }

  /** Validates `input` (throws ZodError if it does not meet it) and stores the project. */
  create(input: ProjectCreate): Project {
    const { repositories, ...values } = ProjectCreate.parse(input);
    try {
      return this.db.transaction((tx) => {
        assertProfilesExist(tx, values.agentProfiles);
        const [row] = tx.insert(projects).values(values).returning().all();
        if (!row) throw new Error("project insert without a row");
        writeRepositories(tx, row.id, repositories);
        const project = this.#read(tx, row);
        this.publishUpdated(tx, project);
        return project;
      });
    } catch (error) {
      translate(error);
    }
  }

  get(projectId: string): Project | null {
    const row = this.db.select().from(projects).where(eq(projects.id, projectId)).get();
    return row ? this.#read(this.db, row) : null;
  }

  /** Fails with invalid_row if any row is not valid: nobody dispatches with a partial list. */
  list(): Project[] {
    const rows = this.db.select().from(projects).orderBy(asc(projects.name)).all();
    const repos = repositoriesOf(
      this.db,
      rows.map((r) => r.id),
    );
    return rows.map((row) => toProject(row, repos.get(row.id) ?? []));
  }

  #read(db: Tx, row: Row): Project {
    return toProject(row, repositoriesOf(db, [row.id]).get(row.id) ?? []);
  }

  /**
   * Replaces the fields present in `patch` and merges `agentProfiles` per phase (null unassigns a
   * phase); null deletes testCommand and bootstrap. A profile id that does not exist is rejected with
   * `profile_not_found`. If the result is not valid, the write is rolled back. Saving publishes
   * `project.updated`, which wakes the scheduler so held tasks are reconsidered.
   */
  update(projectId: string, patch: ProjectUpdate): Project | null {
    const { agentProfiles, repositories, ...values } = ProjectUpdate.parse(patch);
    try {
      return this.db.transaction((tx) => {
        const current = tx.select().from(projects).where(eq(projects.id, projectId)).get();
        if (!current) return null;
        if (agentProfiles) assertProfilesExist(tx, agentProfiles);
        const set = agentProfiles
          ? { ...values, agentProfiles: { ...current.agentProfiles, ...agentProfiles } }
          : values;
        if (Object.keys(set).length === 0 && !repositories) return this.#read(tx, current);
        if (repositories) writeRepositories(tx, projectId, repositories);
        // Always touches the row: a change only in the repositories also moves updatedAt.
        const [row] = tx
          .update(projects)
          .set({ ...set, updatedAt: new Date() })
          .where(eq(projects.id, projectId))
          .returning()
          .all();
        if (!row) throw new Error("project update without a row");
        const project = this.#read(tx, row);
        this.publishUpdated(tx, project);
        return project;
      });
    } catch (error) {
      translate(error);
    }
  }

  private publishUpdated(tx: Pick<LunasqDatabase, "insert" | "transaction">, project: Project) {
    appendEvent(
      tx,
      {
        taskId: null,
        type: PROJECT_UPDATED,
        actor: "human",
        payload: ProjectUpdatedPayload.parse({
          projectId: project.id,
          agentProfiles: project.agentProfiles,
        }),
      },
      { publish: true },
    );
  }

  /** Returns false if it did not exist; throws has_tasks if the project has tasks. */
  delete(projectId: string): boolean {
    try {
      // Its repositories go with it (ON DELETE CASCADE); tasks stop it (RESTRICT).
      return this.db.delete(projects).where(eq(projects.id, projectId)).run().changes > 0;
    } catch (error) {
      translate(error);
    }
  }
}
