import { projectConfigReaderContract } from "@lunasq/domain/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ProjectRepository, ProjectRepositoryError } from "./projects.ts";
import { events, projectRepositories, projects, taskRepositories, tasks } from "./schema.ts";
import { insertAgentProfile, insertProject, insertTask, migratedDatabase } from "./test-helpers.ts";

// A phase profile the schema rejects: it is not an id.
const unsupportedKind = { kind: "gemini" } as unknown as string;

const mainRepo = {
  slug: "lunas-queue",
  remote: "sergiowero/lunas-queue",
  baseBranch: "main",
  localPath: "/repos/lunas-queue",
};

const input = { name: "lunas-queue", repositories: [mainRepo] };

/** `input` with its single repository changed. */
const withRepo = (overrides: Record<string, unknown>, name = input.name) => ({
  name,
  repositories: [{ ...mainRepo, ...overrides }],
});

function repository() {
  const db = migratedDatabase();
  return { db, repo: new ProjectRepository(db) };
}

function errorOf(fn: () => unknown): ProjectRepositoryError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProjectRepositoryError) return error;
    throw error;
  }
  throw new Error("it did not throw");
}

describe("ProjectRepository.create", () => {
  it("stores the project with defaults and returns it validated", () => {
    const { repo } = repository();
    const project = repo.create(input);
    expect(project).toMatchObject({ name: input.name, limits: {} });
    expect(project.repositories).toEqual([
      {
        ...mainRepo,
        id: expect.any(String),
        provider: "github",
        testCommand: null,
        bootstrap: null,
      },
    ]);
    expect(project.agentProfiles).toEqual({
      refine: null,
      implement: null,
      verify: null,
      deliver: null,
    });
    expect(repo.get(project.id)).toEqual(project);
  });

  it("validates the input", () => {
    const { repo } = repository();
    expect(() => repo.create({ ...input, agentProfiles: { verify: unsupportedKind } })).toThrow(
      /"verify"/,
    );
    expect(repo.list()).toEqual([]);
  });

  it("translates a repeated name or path to conflict with the field", () => {
    const { repo } = repository();
    repo.create(input);
    const byName = errorOf(() => repo.create(withRepo({ localPath: "/repos/otra" })));
    expect(byName).toMatchObject({ code: "conflict", field: "name" });
    const byPath = errorOf(() => repo.create({ ...input, name: "otro" }));
    expect(byPath).toMatchObject({ code: "conflict", field: "localPath" });
  });
});

describe("ProjectRepository.get and list", () => {
  it("get returns null for nonexistent ids", () => {
    const { repo } = repository();
    expect(repo.get(crypto.randomUUID())).toBeNull();
    expect(repo.get("no-es-uuid")).toBeNull();
  });

  it("reads old rows with empty JSON as unassigned phases", () => {
    const { db, repo } = repository();
    const row = insertProject(db, { agentProfiles: {} });
    expect(repo.get(row.id)?.agentProfiles.refine).toBeNull();
  });

  it("fails with invalid_row if the stored JSON does not meet the schema", () => {
    const { db, repo } = repository();
    const row = insertProject(db, { agentProfiles: { verify: unsupportedKind } });
    expect(errorOf(() => repo.get(row.id))).toMatchObject({ code: "invalid_row" });
  });
});

describe("ProjectRepository.update", () => {
  it("replaces only the present fields", () => {
    const { db, repo } = repository();
    const profile = insertAgentProfile(db);
    const created = repo.create({
      ...withRepo({ testCommand: "pnpm test" }),
      agentProfiles: { implement: profile.id },
    });
    const updated = repo.update(created.id, { limits: { concurrency: 3 } });
    expect(updated).toMatchObject({ limits: { concurrency: 3 }, name: input.name });
    expect(updated?.repositories).toEqual(created.repositories);
    expect(updated?.agentProfiles.implement).toBe(profile.id);
  });

  it("an empty patch returns the project unchanged", () => {
    const { repo } = repository();
    const created = repo.create(input);
    expect(repo.update(created.id, {})).toEqual(created);
  });

  it("returns null if the project does not exist", () => {
    const { repo } = repository();
    expect(repo.update(crypto.randomUUID(), { name: "other" })).toBeNull();
  });

  it("rejects a phase profile that is not an id without touching the row", () => {
    const { repo } = repository();
    const created = repo.create(input);
    expect(() => repo.update(created.id, { agentProfiles: { verify: unsupportedKind } })).toThrow(
      /verify/,
    );
    expect(repo.get(created.id)).toEqual(created);
  });

  it("translates a repeated name to conflict", () => {
    const { repo } = repository();
    repo.create(input);
    const other = repo.create(withRepo({ localPath: "/repos/otro" }, "otro"));
    const error = errorOf(() => repo.update(other.id, { name: input.name }));
    expect(error).toMatchObject({ code: "conflict", field: "name" });
  });
});

describe("ProjectRepository.delete", () => {
  it("deletes a project without tasks", () => {
    const { repo } = repository();
    const created = repo.create(input);
    expect(repo.delete(created.id)).toBe(true);
    expect(repo.get(created.id)).toBeNull();
    expect(repo.delete(created.id)).toBe(false);
  });

  it("fails with has_tasks if the project has tasks", () => {
    const { db, repo } = repository();
    const created = repo.create(input);
    insertTask(db, created.id);
    expect(errorOf(() => repo.delete(created.id))).toMatchObject({ code: "has_tasks" });
    expect(db.select().from(projects).where(eq(projects.id, created.id)).all()).toHaveLength(1);
  });
});

projectConfigReaderContract("repositorio SQLite", (configs) => {
  const db = migratedDatabase();
  for (const { repositories, ...config } of configs) {
    db.insert(projects).values(config).run();
    repositories.forEach((repository, position) => {
      db.insert(projectRepositories)
        .values({ ...repository, projectId: config.id, position })
        .run();
    });
  }
  return new ProjectRepository(db);
});

describe("ProjectRepository: review findings", () => {
  it("update renueva updatedAt", () => {
    const { db, repo } = repository();
    const old = new Date("2020-01-01T00:00:00Z");
    const row = insertProject(db, { createdAt: old, updatedAt: old });
    const updated = repo.update(row.id, { name: "renamed" });
    expect(updated?.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(updated?.createdAt).toEqual(old);
  });

  it("the PATCH of agentProfiles merges per phase and null unassigns", () => {
    const { db, repo } = repository();
    const opus = insertAgentProfile(db);
    const sonnet = insertAgentProfile(db);
    const created = repo.create({ ...input, agentProfiles: { implement: opus.id } });
    const updated = repo.update(created.id, { agentProfiles: { verify: sonnet.id } });
    expect(updated?.agentProfiles).toMatchObject({ implement: opus.id, verify: sonnet.id });
    const cleared = repo.update(created.id, { agentProfiles: { implement: null } });
    expect(cleared?.agentProfiles).toMatchObject({ implement: null, verify: sonnet.id });
  });

  it("rolls back the update if the resulting row is not valid", () => {
    const { db, repo } = repository();
    const row = insertProject(db, { agentProfiles: { verify: { kind: "gemini" } } });
    expect(errorOf(() => repo.update(row.id, { name: "renamed" }))).toMatchObject({
      code: "invalid_row",
    });
    const [stored] = db.select().from(projects).where(eq(projects.id, row.id)).all();
    expect(stored?.name).toBe(row.name);
  });

  it("a PATCH can fix the invalid phase of a row", () => {
    const { db, repo } = repository();
    const row = insertProject(db, { agentProfiles: { verify: { kind: "gemini" } } });
    const profile = insertAgentProfile(db);
    const fixed = repo.update(row.id, { agentProfiles: { verify: profile.id } });
    expect(fixed?.agentProfiles.verify).toBe(profile.id);
  });

  it("list fails with invalid_row if any row is not valid", () => {
    const { db, repo } = repository();
    repo.create(input);
    insertProject(db, { limits: { concurrency: 0 } });
    expect(errorOf(() => repo.list())).toMatchObject({ code: "invalid_row" });
  });

  it("uniqueness of localPath uses the normalized path", () => {
    const { repo } = repository();
    repo.create(input);
    const error = errorOf(() =>
      repo.create(withRepo({ localPath: `${mainRepo.localPath}/` }, "otro")),
    );
    expect(error).toMatchObject({ code: "conflict", field: "localPath" });
  });
});

describe("ProjectRepository: agent profiles", () => {
  const eventTypes = (db: ReturnType<typeof migratedDatabase>) =>
    db
      .select({ type: events.type, taskId: events.taskId })
      .from(events)
      .all()
      .map((e) => e.type);

  it("rejects a phase that references a profile that does not exist, writing nothing", () => {
    const { db, repo } = repository();
    const missing = crypto.randomUUID();
    const error = errorOf(() => repo.create({ ...input, agentProfiles: { implement: missing } }));
    expect(error).toMatchObject({ code: "profile_not_found", phases: ["implement"] });
    expect(repo.list()).toEqual([]);

    const created = repo.create(input);
    const patch = errorOf(() =>
      repo.update(created.id, { name: "renamed", agentProfiles: { refine: missing } }),
    );
    expect(patch).toMatchObject({ code: "profile_not_found", phases: ["refine"] });
    expect(repo.get(created.id)).toEqual(created);
    expect(eventTypes(db).filter((t) => t === "project.updated")).toHaveLength(1);
  });

  it("saving a project records project.updated, a global event with its phase profiles", () => {
    const { db, repo } = repository();
    const profile = insertAgentProfile(db);
    const created = repo.create(input);
    repo.update(created.id, { agentProfiles: { refine: profile.id } });
    const saved = db
      .select()
      .from(events)
      .all()
      .filter((e) => e.type === "project.updated");
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({
      taskId: null,
      payload: { projectId: created.id, agentProfiles: { refine: profile.id, implement: null } },
    });
  });
});

describe("ProjectRepository: icon and color", () => {
  it("stores and returns the icon and the color of a new project", () => {
    const { repo } = repository();
    const project = repo.create({ ...input, icon: "rocket", color: "teal" });
    expect(project).toMatchObject({ icon: "rocket", color: "teal" });
    expect(repo.get(project.id)).toMatchObject({ icon: "rocket", color: "teal" });
  });

  it("a project created without icon or color has null in both", () => {
    const { repo } = repository();
    const project = repo.create(input);
    expect(project).toMatchObject({ icon: null, color: null });
    expect(repo.get(project.id)).toMatchObject({ icon: null, color: null });
  });

  it("rejects an icon or a color outside their sets and stores nothing", () => {
    const { repo } = repository();
    expect(() => repo.create({ ...input, icon: "unicorn" as never })).toThrow(/icon/);
    expect(() => repo.create({ ...input, color: "#ff0000" as never })).toThrow(/color/);
    expect(repo.list()).toEqual([]);
  });

  it("an update that sends color null clears it and keeps the icon", () => {
    const { repo } = repository();
    const { id } = repo.create({ ...input, icon: "rocket", color: "teal" });
    expect(repo.update(id, { color: null })).toMatchObject({ icon: "rocket", color: null });
    expect(repo.get(id)).toMatchObject({ icon: "rocket", color: null });
  });

  it("an update that sets only the icon keeps the color", () => {
    const { repo } = repository();
    const { id } = repo.create({ ...input, color: "blue" });
    expect(repo.update(id, { icon: "database" })).toMatchObject({
      icon: "database",
      color: "blue",
    });
  });

  it("an update with an invalid icon is rejected and leaves the row unchanged", () => {
    const { repo } = repository();
    const { id } = repo.create({ ...input, icon: "rocket" });
    expect(() => repo.update(id, { icon: "unicorn" as never })).toThrow(/icon/);
    expect(repo.get(id)?.icon).toBe("rocket");
  });

  it("an update of other fields does not touch the icon or the color", () => {
    const { repo } = repository();
    const { id } = repo.create({ ...input, icon: "bolt", color: "pink" });
    expect(repo.update(id, { name: "renamed" })).toMatchObject({
      name: "renamed",
      icon: "bolt",
      color: "pink",
    });
  });
});

describe("ProjectRepository: repositories", () => {
  const billing = {
    slug: "billing",
    remote: "acme/billing",
    baseBranch: "dev",
    localPath: "/r/billing",
  };

  it("keeps several repositories in the given order", () => {
    const { repo } = repository();
    const project = repo.create({ name: "suite", repositories: [billing, mainRepo] });
    expect(project.repositories.map((r) => r.slug)).toEqual(["billing", "lunas-queue"]);
    expect(repo.get(project.id)).toEqual(project);
    expect(repo.list()).toEqual([project]);
  });

  it("an update replaces the set: keeps ids it names, adds new ones and removes the missing", () => {
    const { repo } = repository();
    const project = repo.create({ name: "suite", repositories: [mainRepo, billing] });
    const [main] = project.repositories;
    const updated = repo.update(project.id, {
      repositories: [
        { ...billing, slug: "web", remote: "acme/web", localPath: "/r/web" },
        { ...mainRepo, id: main?.id, baseBranch: "develop", testCommand: "pnpm test" },
      ],
    });
    expect(updated?.repositories).toEqual([
      expect.objectContaining({ slug: "web", id: expect.any(String) }),
      expect.objectContaining({ id: main?.id, baseBranch: "develop", testCommand: "pnpm test" }),
    ]);
    expect(updated?.repositories.map((r) => r.id)).not.toContain(project.repositories[1]?.id);
  });

  it("swapping the slugs of two repositories does not collide", () => {
    const { repo } = repository();
    const project = repo.create({ name: "suite", repositories: [mainRepo, billing] });
    const [a, b] = project.repositories;
    const updated = repo.update(project.id, {
      repositories: [
        { ...mainRepo, id: a?.id, slug: "billing" },
        { ...billing, id: b?.id, slug: "lunas-queue" },
      ],
    });
    expect(updated?.repositories.map((r) => [r.id, r.slug])).toEqual([
      [a?.id, "billing"],
      [b?.id, "lunas-queue"],
    ]);
  });

  it("rejects an id of another project and a repository that tasks work in", () => {
    const { db, repo } = repository();
    const project = repo.create({ name: "suite", repositories: [mainRepo, billing] });
    const foreign = errorOf(() =>
      repo.update(project.id, { repositories: [{ ...mainRepo, id: crypto.randomUUID() }] }),
    );
    expect(foreign).toMatchObject({ code: "repository_not_found" });
    const task = insertTask(db, project.id);
    const used = project.repositories[1];
    if (!used) throw new Error("missing repository");
    db.insert(taskRepositories).values({ taskId: task.id, repositoryId: used.id }).run();
    const inUse = errorOf(() =>
      repo.update(project.id, {
        repositories: [{ ...mainRepo, id: project.repositories[0]?.id }],
      }),
    );
    expect(inUse).toMatchObject({ code: "repository_in_use" });
    expect(repo.get(project.id)).toEqual(project);
  });

  it("renames a slug only while no task of the project is alive", () => {
    const { db, repo } = repository();
    const project = repo.create({ name: "suite", repositories: [mainRepo, billing] });
    const ids = project.repositories.map((r) => r.id);
    const renamed = (slug: string) => ({
      repositories: [
        { ...mainRepo, id: ids[0] },
        { ...billing, id: ids[1], slug },
      ],
    });
    const task = insertTask(db, project.id, { state: "in_progress" });

    expect(errorOf(() => repo.update(project.id, renamed("invoices")))).toMatchObject({
      code: "repository_in_use",
    });
    expect(repo.get(project.id)).toEqual(project);

    db.update(tasks).set({ state: "completed" }).where(eq(tasks.id, task.id)).run();
    expect(repo.update(project.id, renamed("invoices"))?.repositories[1]?.slug).toBe("invoices");
  });

  it("a checkout already used by another project's repository is a localPath conflict", () => {
    const { repo } = repository();
    repo.create(input);
    const error = errorOf(() =>
      repo.create({ name: "otro", repositories: [{ ...billing, localPath: mainRepo.localPath }] }),
    );
    expect(error).toMatchObject({ code: "conflict", field: "localPath" });
  });
});
