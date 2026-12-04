import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach } from "vitest";
import { type LunasqDatabase, migrateDatabase, openDatabase } from "./client.ts";
import {
  agentProfiles,
  projectRepositories,
  projects,
  runs,
  taskRepositories,
  tasks,
} from "./schema.ts";

const opened: { db: LunasqDatabase; dir: string }[] = [];

afterEach(() => {
  for (const { db, dir } of opened.splice(0)) {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Database in a temporary file, not migrated. It is closed and deleted at the end of each test. */
export function freshDatabase(): { db: LunasqDatabase; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "lunasq-db-"));
  const file = join(dir, "lunasq.db");
  const db = openDatabase(file);
  opened.push({ db, dir });
  return { db, file };
}

/** Temporary database with the migrations applied. */
export function migratedDatabase(): LunasqDatabase {
  const { db } = freshDatabase();
  migrateDatabase(db);
  return db;
}

let seq = 0;

/** Models of an agent profile: provider, optional model, optional effort and args. */
export type TestProfileModel = {
  kind: "claude" | "copilot" | "codex" | "opencode";
  model?: string;
  effort?: string;
  args?: string[];
};

/**
 * Inserts an agent profile (one Claude model by default) and returns its id. It writes only the
 * columns every migration has, so it also works on databases trimmed to an older migration; the
 * appearance columns take their defaults.
 */
export function insertAgentProfile(
  db: LunasqDatabase,
  overrides: { name?: string; models?: TestProfileModel[] } = {},
) {
  seq += 1;
  const id = randomUUID();
  const models = (overrides.models ?? [{ kind: "claude" }]).map((m) => ({ args: [], ...m }));
  db.$client
    .prepare("insert into agent_profiles (id, name, models) values (?, ?, ?)")
    .run(id, overrides.name ?? `perfil-${seq}`, JSON.stringify(models));
  return { id };
}

const PHASES = ["refine", "implement", "verify", "deliver"] as const;

/** Phase profiles that all point at `profileId` (what a configured project looks like). */
export function allPhasesWith(profileId: string | null) {
  return Object.fromEntries(PHASES.map((phase) => [phase, profileId]));
}

/** Every phase on the shared "default" profile; `{}` on databases migrated before profiles existed. */
function defaultPhaseProfiles(db: LunasqDatabase): Record<string, unknown> {
  const hasTable = db.$client
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'agent_profiles'")
    .get();
  if (!hasTable) return {};
  // Only the id: databases trimmed to an older migration lack the columns of the newer ones.
  const existing = db
    .select({ id: agentProfiles.id })
    .from(agentProfiles)
    .where(eq(agentProfiles.name, "default"))
    .get();
  return allPhasesWith(existing?.id ?? insertAgentProfile(db, { name: "default" }).id);
}

/**
 * Inserts a project. Unless the test passes its own `agentProfiles`, every phase is assigned to a
 * default Claude profile (created once per database) so the project can be dispatched.
 */
export function insertProject(
  db: LunasqDatabase,
  overrides: Partial<typeof projects.$inferInsert> &
    Partial<
      Pick<
        typeof projectRepositories.$inferInsert,
        "slug" | "remote" | "baseBranch" | "localPath" | "testCommand" | "bootstrap"
      >
    > = {},
) {
  seq += 1;
  const { slug, remote, baseBranch, localPath, testCommand, bootstrap, ...project } = overrides;
  const assigned = project.agentProfiles ?? defaultPhaseProfiles(db);
  const [row] = db
    .insert(projects)
    .values({ name: `proyecto-${seq}`, ...project, agentProfiles: assigned })
    .returning()
    .all();
  if (!row) throw new Error("project insert without a row");
  const repository = insertRepository(db, row.id, {
    slug: slug ?? `proyecto-${seq}`,
    remote: remote ?? `sergiowero/proyecto-${seq}`,
    baseBranch: baseBranch ?? "main",
    localPath: localPath ?? `/tmp/proyecto-${seq}`,
    testCommand: testCommand ?? null,
    bootstrap: bootstrap ?? null,
  });
  return {
    ...row,
    repositoryId: repository.id,
    localPath: repository.localPath,
    baseBranch: repository.baseBranch,
  };
}

/** Adds a repository to a project, after the ones it has. */
export function insertRepository(
  db: LunasqDatabase,
  projectId: string,
  overrides: Partial<typeof projectRepositories.$inferInsert> = {},
) {
  seq += 1;
  const position = db
    .select({ id: projectRepositories.id })
    .from(projectRepositories)
    .where(eq(projectRepositories.projectId, projectId))
    .all().length;
  const [row] = db
    .insert(projectRepositories)
    .values({
      projectId,
      slug: `repo-${seq}`,
      remote: `sergiowero/repo-${seq}`,
      baseBranch: "main",
      localPath: `/tmp/repo-${seq}`,
      position,
      ...overrides,
    })
    .returning()
    .all();
  if (!row) throw new Error("repository insert without a row");
  return row;
}

/**
 * Inserts a task. `worktreePath` and `prUrl` are shortcuts: they put the task in the project's
 * first repository (or `repositoryId`) with that worktree and PR, and `prState` in both places.
 */
export function insertTask(
  db: LunasqDatabase,
  projectId: string,
  overrides: Partial<typeof tasks.$inferInsert> & {
    worktreePath?: string | null;
    prUrl?: string | null;
    repositoryId?: string;
  } = {},
) {
  const { worktreePath, prUrl, repositoryId, ...values } = overrides;
  const [row] = db
    .insert(tasks)
    .values({ projectId, goal: "Hacer algo", priority: 100, ...values })
    .returning({ id: tasks.id })
    .all();
  if (!row) throw new Error("task insert without a row");
  if (worktreePath != null || prUrl != null) {
    const repository =
      repositoryId ??
      db
        .select({ id: projectRepositories.id })
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, projectId))
        .orderBy(projectRepositories.position)
        .get()?.id;
    if (!repository) throw new Error(`project ${projectId} has no repository`);
    insertTaskRepository(db, row.id, repository, {
      worktreePath: worktreePath ?? null,
      prUrl: prUrl ?? null,
      prState: prUrl != null ? (values.prState ?? "open") : null,
    });
  }
  // Re-reads the row: RETURNING does not see the number the tasks_assign_number trigger assigns.
  const task = db.select().from(tasks).where(eq(tasks.id, row.id)).get();
  if (!task) throw new Error("task inserted without a row");
  return task;
}

/** Puts the task in a repository of its project, with its worktree and PR. */
export function insertTaskRepository(
  db: LunasqDatabase,
  taskId: string,
  repositoryId: string,
  values: Partial<
    Pick<typeof taskRepositories.$inferInsert, "worktreePath" | "prUrl" | "prState">
  > = {},
) {
  const insert = db.insert(taskRepositories).values({ taskId, repositoryId, ...values });
  if (Object.keys(values).length === 0) insert.onConflictDoNothing().run();
  else
    insert
      .onConflictDoUpdate({
        target: [taskRepositories.taskId, taskRepositories.repositoryId],
        set: values,
      })
      .run();
}

export function insertRun(
  db: LunasqDatabase,
  taskId: string,
  overrides: Partial<typeof runs.$inferInsert> = {},
) {
  seq += 1;
  const [row] = db
    .insert(runs)
    .values({
      taskId,
      phase: "implement",
      agentKind: "claude",
      runToken: `token-${seq}`,
      ...overrides,
    })
    .returning()
    .all();
  if (!row) throw new Error("run insert without a row");
  return row;
}

/** Puts the task in a state without going through the state machine: only to prepare tests. */
export function setTaskPosition(
  db: LunasqDatabase,
  taskId: string,
  position: Pick<
    typeof tasks.$inferInsert,
    "state" | "subState" | "verificationIteration" | "verificationCycleStart"
  >,
) {
  db.update(tasks).set(position).where(eq(tasks.id, taskId)).run();
}
