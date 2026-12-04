import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  PROFILE_COLORS,
  PROFILE_ICONS,
  TaskCreatedPayload,
  TaskUpdatedPayload,
} from "@lunasq/schemas";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it } from "vitest";
import { migrateDatabase, migrationsFolder, openDatabase } from "./client.ts";
import { QuestionRepository } from "./questions.ts";
import { freshDatabase } from "./test-helpers.ts";

const TABLES = [
  "agent_profiles",
  "app_settings",
  "events",
  "outbox",
  "project_repositories",
  "projects",
  "questions",
  "run_subagents",
  "runs",
  "specs",
  "task_dependencies",
  "task_instructions",
  "task_repositories",
  "tasks",
  "usage_records",
];

function userTables(db: ReturnType<typeof openDatabase>): string[] {
  return db.$client
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name",
    )
    .pluck()
    .all() as string[];
}

describe("openDatabase", () => {
  it("opens in WAL with foreign keys active and busy_timeout", () => {
    const { db } = freshDatabase();
    expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.$client.pragma("busy_timeout", { simple: true })).toBeGreaterThan(0);
  });
});

const PROJECT_UUID = "6f1c1c1e-2b7a-4c58-9d3e-0a1b2c3d4e5f";

describe("migrations", () => {
  it("apply cleanly on an empty database and create all the tables", () => {
    const { db } = freshDatabase();
    expect(userTables(db)).toEqual([]);
    migrateDatabase(db);
    expect(userTables(db)).toEqual(TABLES);
    expect(db.$client.pragma("foreign_key_check")).toEqual([]);
    expect(db.$client.pragma("integrity_check", { simple: true })).toBe("ok");
  });

  it("are idempotent: applying twice changes nothing", () => {
    const { db, file } = freshDatabase();
    migrateDatabase(db);
    const applied = db.$client.prepare("select count(*) from __drizzle_migrations").pluck().get();
    db.$client.close();

    const reopened = openDatabase(file);
    try {
      expect(() => migrateDatabase(reopened)).not.toThrow();
      expect(
        reopened.$client.prepare("select count(*) from __drizzle_migrations").pluck().get(),
      ).toBe(applied);
      expect(userTables(reopened)).toEqual(TABLES);
    } finally {
      reopened.$client.close();
    }
  });

  it("the settings migration keeps the outbox and events rows of a database already in use", () => {
    const { db } = freshDatabase();
    // Database in the state before migration 0011: the journal is trimmed to the first eleven.
    const previous = mkdtempSync(join(tmpdir(), "lunasq-migrations-"));
    try {
      cpSync(migrationsFolder, previous, { recursive: true });
      const journalFile = join(previous, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as { entries: unknown[] };
      journal.entries = journal.entries.slice(0, 11);
      writeFileSync(journalFile, JSON.stringify(journal));
      migrate(db, { migrationsFolder: previous });
    } finally {
      rmSync(previous, { recursive: true, force: true });
    }
    const sqlite = db.$client;
    sqlite
      .prepare(
        "insert into projects (id, name, repo, base_branch, local_path) values ('p', 'p', 'o/p', 'main', '/tmp/p')",
      )
      .run();
    sqlite
      .prepare(
        "insert into tasks (id, project_id, number, intent, state, sub_state, priority) values ('t', 'p', 1, 'i', 'draft', 'queued', 0)",
      )
      .run();
    sqlite
      .prepare("insert into events (task_id, type, actor) values ('t', 'task.created', 'system')")
      .run();
    sqlite
      .prepare("insert into outbox (event_id, topic, published_at) values (1, 'task.created', 5)")
      .run();

    migrateDatabase(db);

    expect(sqlite.prepare("select count(*) from events").pluck().get()).toBe(1);
    expect(sqlite.prepare("select event_id, topic, published_at from outbox").all()).toEqual([
      { event_id: 1, topic: "task.created", published_at: 5 },
    ]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("the options migration leaves existing questions with null options and answerable", () => {
    const { db } = freshDatabase();
    // Database before migration 0012: the journal is trimmed to the first twelve.
    const previous = mkdtempSync(join(tmpdir(), "lunasq-migrations-"));
    try {
      cpSync(migrationsFolder, previous, { recursive: true });
      const journalFile = join(previous, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as { entries: unknown[] };
      journal.entries = journal.entries.slice(0, 12);
      writeFileSync(journalFile, JSON.stringify(journal));
      migrate(db, { migrationsFolder: previous });
    } finally {
      rmSync(previous, { recursive: true, force: true });
    }
    const sqlite = db.$client;
    sqlite
      .prepare(
        "insert into projects (id, name, repo, base_branch, local_path) values ('p', 'p', 'o/p', 'main', '/tmp/p')",
      )
      .run();
    sqlite
      .prepare(
        "insert into tasks (id, project_id, number, intent, state, sub_state, priority) values ('t', 'p', 1, 'i', 'in_progress', 'waiting_human', 0)",
      )
      .run();
    sqlite
      .prepare("insert into questions (id, task_id, question) values ('q', 't', '¿Sigo?')")
      .run();

    migrateDatabase(db);

    expect(sqlite.prepare("select options from questions where id = 'q'").pluck().get()).toBeNull();
    expect(
      new QuestionRepository(db).answer("q", { answer: "Sí", agentAlive: true }),
    ).toMatchObject({ ok: true, question: { options: null, answer: "Sí" } });
  });

  it("the appearance migration gives every existing profile an icon and a color of the sets", () => {
    const { db } = freshDatabase();
    // Database before migration 0022: the journal is trimmed to the first twenty-two.
    const previous = mkdtempSync(join(tmpdir(), "lunasq-migrations-"));
    try {
      cpSync(migrationsFolder, previous, { recursive: true });
      const journalFile = join(previous, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as { entries: unknown[] };
      journal.entries = journal.entries.slice(0, 22);
      writeFileSync(journalFile, JSON.stringify(journal));
      migrate(db, { migrationsFolder: previous });
    } finally {
      rmSync(previous, { recursive: true, force: true });
    }
    const sqlite = db.$client;
    const insert = sqlite.prepare("insert into agent_profiles (id, name, models) values (?, ?, ?)");
    const models = JSON.stringify([{ kind: "claude", model: "opus", args: [] }]);
    for (let i = 0; i < 40; i++) insert.run(crypto.randomUUID(), `profile-${i}`, models);

    migrateDatabase(db);

    const rows = sqlite
      .prepare("select name, models, icon, color from agent_profiles order by name")
      .all() as { name: string; models: string; icon: string; color: string }[];
    expect(rows).toHaveLength(40);
    for (const row of rows) {
      expect(PROFILE_ICONS).toContain(row.icon);
      expect(PROFILE_COLORS).toContain(row.color);
      expect(row.models).toBe(models);
    }
    expect(new Set(rows.map((r) => r.name)).size).toBe(40);
    // Random, not constant: 40 rows with the same pair would be a broken draw.
    expect(new Set(rows.map((r) => `${r.icon}/${r.color}`)).size).toBeGreaterThan(1);
  });

  it("the multi-repo migration moves each project's repository and each task's worktree and PR", () => {
    const { db } = freshDatabase();
    // Database before migration 0023: the journal is trimmed to the first twenty-three.
    const previous = mkdtempSync(join(tmpdir(), "lunasq-migrations-"));
    try {
      cpSync(migrationsFolder, previous, { recursive: true });
      const journalFile = join(previous, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as { entries: unknown[] };
      journal.entries = journal.entries.slice(0, 23);
      writeFileSync(journalFile, JSON.stringify(journal));
      migrate(db, { migrationsFolder: previous });
    } finally {
      rmSync(previous, { recursive: true, force: true });
    }
    const sqlite = db.$client;
    const projectId = crypto.randomUUID();
    sqlite
      .prepare(
        "insert into projects (id, name, repo, base_branch, local_path, test_command, bootstrap, herdr_workspace_id) values (?, 'Alfa', 'acme/Lunas.Queue', 'main', '/r/alfa', 'pnpm test', 'pnpm i', 'w1')",
      )
      .run(projectId);
    const odd = crypto.randomUUID();
    sqlite
      .prepare(
        "insert into projects (id, name, repo, base_branch, local_path) values (?, 'Beta', 'acme/_x', 'dev', '/r/beta')",
      )
      .run(odd);
    const insertTask = sqlite.prepare(
      "insert into tasks (id, project_id, goal, priority, state, branch, worktree_path, pr_url, pr_state) values (?, ?, 'g', 1, ?, ?, ?, ?, ?)",
    );
    const [delivered, working, idle] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    insertTask.run(
      delivered,
      projectId,
      "completed",
      "lunasq/a",
      null,
      "https://github.com/acme/x/pull/1",
      "merged",
    );
    insertTask.run(working, projectId, "in_progress", "lunasq/b", "/wt/b", null, null);
    insertTask.run(idle, projectId, "draft", null, null, null, null);

    migrateDatabase(db);

    const repos = sqlite
      .prepare("select * from project_repositories order by local_path")
      .all() as Record<string, unknown>[];
    expect(repos).toEqual([
      expect.objectContaining({
        id: projectId,
        project_id: projectId,
        slug: "lunas.queue",
        provider: "github",
        remote: "acme/Lunas.Queue",
        base_branch: "main",
        local_path: "/r/alfa",
        test_command: "pnpm test",
        bootstrap: "pnpm i",
        position: 0,
        herdr_workspace_id: "w1",
      }),
      expect.objectContaining({ id: odd, slug: "r_x", base_branch: "dev", test_command: null }),
    ]);
    const taskRepos = sqlite
      .prepare(
        "select task_id, repository_id, worktree_path, pr_url, pr_state from task_repositories order by worktree_path",
      )
      .all();
    expect(taskRepos).toEqual([
      {
        task_id: delivered,
        repository_id: projectId,
        worktree_path: null,
        pr_url: "https://github.com/acme/x/pull/1",
        pr_state: "merged",
      },
      {
        task_id: working,
        repository_id: projectId,
        worktree_path: "/wt/b",
        pr_url: null,
        pr_state: null,
      },
    ]);
    expect(
      sqlite.prepare("select branch, pr_state from tasks where id = ?").get(delivered),
    ).toEqual({
      branch: "lunasq/a",
      pr_state: "merged",
    });
  });

  it("the goal migration renames the task column and rewrites the stored event payloads", () => {
    const { db } = freshDatabase();
    // Database before migration 0017: the journal is trimmed to the first seventeen.
    const previous = mkdtempSync(join(tmpdir(), "lunasq-migrations-"));
    try {
      cpSync(migrationsFolder, previous, { recursive: true });
      const journalFile = join(previous, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as { entries: unknown[] };
      journal.entries = journal.entries.slice(0, 17);
      writeFileSync(journalFile, JSON.stringify(journal));
      migrate(db, { migrationsFolder: previous });
    } finally {
      rmSync(previous, { recursive: true, force: true });
    }
    const sqlite = db.$client;
    sqlite
      .prepare(
        "insert into projects (id, name, repo, base_branch, local_path) values ('p', 'p', 'o/p', 'main', '/tmp/p')",
      )
      .run();
    sqlite
      .prepare(
        "insert into tasks (id, project_id, number, intent, state, sub_state, priority) values ('t', 'p', 1, 'Do it', 'draft', 'queued', 0)",
      )
      .run();
    const insertEvent = sqlite.prepare(
      "insert into events (task_id, type, actor, payload) values ('t', ?, 'human', ?)",
    );
    insertEvent.run(
      "task.created",
      JSON.stringify({
        projectId: PROJECT_UUID,
        intent: "Do it",
        tags: [],
        priority: 0,
        causedBy: null,
        dependsOn: [],
      }),
    );
    insertEvent.run(
      "task.updated",
      JSON.stringify({ from: { intent: "Do it" }, to: { intent: "Do more", priority: 3 } }),
    );
    insertEvent.run("task.updated", JSON.stringify({ from: { priority: 0 }, to: { priority: 3 } }));

    migrateDatabase(db);

    const columns = (
      sqlite.prepare("select name from pragma_table_info('tasks')").pluck().all() as string[]
    ).filter((name) => name === "goal" || name === "intent");
    expect(columns).toEqual(["goal"]);
    expect(sqlite.prepare("select goal from tasks where id = 't'").pluck().get()).toBe("Do it");
    const payloads = (
      sqlite.prepare("select payload from events order by id").pluck().all() as string[]
    ).map((p) => JSON.parse(p));
    expect(payloads).toEqual([
      {
        projectId: PROJECT_UUID,
        goal: "Do it",
        tags: [],
        priority: 0,
        causedBy: null,
        dependsOn: [],
      },
      { from: { goal: "Do it" }, to: { goal: "Do more", priority: 3 } },
      { from: { priority: 0 }, to: { priority: 3 } },
    ]);
    expect(() => TaskCreatedPayload.parse(payloads[0])).not.toThrow();
    expect(() => TaskUpdatedPayload.parse(payloads[1])).not.toThrow();
    expect(() => TaskUpdatedPayload.parse(payloads[2])).not.toThrow();
    // The log is still append-only once the migration is done.
    expect(() => sqlite.prepare("update events set payload = null").run()).toThrow(/append-only/);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("are in sync with the Drizzle schema", () => {
    const out = mkdtempSync(join(tmpdir(), "lunasq-drizzle-"));
    try {
      cpSync(migrationsFolder, out, { recursive: true });
      const before = readdirSync(out).sort();
      const cwd = join(import.meta.dirname, "..");
      // drizzle-kit prepends "./" to --out, so the path must be relative.
      const result = spawnSync(
        "pnpm",
        [
          "exec",
          "drizzle-kit",
          "generate",
          "--dialect=sqlite",
          "--schema=src/schema.ts",
          `--out=${relative(cwd, out)}`,
        ],
        { cwd, encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("No schema changes");
      expect(readdirSync(out).sort()).toEqual(before);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 30_000);
});
