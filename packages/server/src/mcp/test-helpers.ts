// Harness for the LunasQ MCP contract tests: the official MCP client talks to the in-memory
// Hono app, with the test gate and the commit check faked.
import { readFileSync } from "node:fs";
import {
  appendEvent,
  type LunasqDatabase,
  RunSubagentRepository,
  SpecRepository,
  TaskRepository,
} from "@lunasq/db";
import {
  insertProject,
  insertRun,
  insertTask,
  migratedDatabase,
  setTaskPosition,
} from "@lunasq/db/test-helpers";
import { type Phase, type StatePosition, TEST_GATE_EXECUTED } from "@lunasq/schemas";
import type { CopilotReviewerExecutor, ReviewerExecutor } from "./copilot-reviewer.ts";

type Position = StatePosition & { verificationIteration?: number };

import { specContentExample } from "@lunasq/schemas/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach } from "vitest";
import { createApp } from "../app.ts";
import type {
  CommitCheckInput,
  CommitVerifier,
  PhaseHookInput,
  PhaseHookResult,
  PhaseHooks,
  TaskWorkspaces,
  TestGate,
  TestGateInput,
  TestGateResult,
} from "./ports.ts";
import { RUN_TOKEN_HEADER } from "./routes.ts";

const examples = new URL("../../../schemas/examples/handoff/v1/valid/", import.meta.url);

type Example = "refinement" | "implementation" | "verification-pass" | "verification-reject";

/** Example valid handoff with the ids of the Run that sends it. */
export function handoffFor(
  example: Example,
  run: { id: string; taskId: string },
): Record<string, unknown> & { body: Record<string, unknown> } {
  const handoff = JSON.parse(readFileSync(new URL(`${example}.json`, examples), "utf8"));
  return { ...handoff, taskId: run.taskId, runId: run.id };
}

/** Valid submit_result handoff with the ids of the Run that sends it. */
export function resultFor(
  run: { id: string; taskId: string },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId: run.taskId,
    runId: run.id,
    phase: "refinement",
    summary: "SQLite basta para un solo proceso.",
    title: "Elegir la base de datos",
    resultKind: "research",
    result: "# Hallazgos\n\nSQLite basta para un solo proceso.",
    ...overrides,
  };
}

export class FakeTestGate implements TestGate {
  readonly calls: TestGateInput[] = [];
  result: TestGateResult = { passed: true, output: "all green" };

  async run(input: TestGateInput): Promise<TestGateResult> {
    this.calls.push(input);
    return this.result;
  }
}

/** Fake phase hooks: they record each point and return the result configured per point. */
export class FakePhaseHooks implements PhaseHooks {
  readonly calls: PhaseHookInput[] = [];
  results: Partial<Record<PhaseHookInput["point"], PhaseHookResult>> = {};
  /** Called before returning the result: simulates a hook that commits or takes long. */
  onRun: ((input: PhaseHookInput) => void) | null = null;

  async run(input: PhaseHookInput): Promise<PhaseHookResult> {
    this.calls.push(input);
    this.onRun?.(input);
    return (
      this.results[input.point] ?? {
        outcome: "passed",
        escalated: false,
        failedScript: null,
        error: null,
      }
    );
  }
}

/** Task directories under `/tasks`; addRepository records the repositories it receives. */
export class FakeTaskWorkspaces implements TaskWorkspaces {
  readonly added: { taskId: string; repositoryId: string }[] = [];
  /** Error addRepository throws, as if the worktree could not be created. */
  failure: Error | null = null;
  /** Called when a repository is added: lets the test record its worktree like WorktreeService. */
  onAdd: ((taskId: string, repositoryId: string) => void) | null = null;

  taskDir(taskId: string): string {
    return `/tasks/${taskId}`;
  }

  async addRepository(taskId: string, repositoryId: string): Promise<void> {
    if (this.failure) throw this.failure;
    this.added.push({ taskId, repositoryId });
    this.onAdd?.(taskId, repositoryId);
  }
}

export class FakeCommitVerifier implements CommitVerifier {
  readonly calls: CommitCheckInput[] = [];
  absent = new Set<string>();

  /** Commits of each worktree's branch; a worktree left out has every commit not in `absent`. */
  commitsIn = new Map<string, string[]>();

  async missing(input: CommitCheckInput): Promise<string[]> {
    this.calls.push(input);
    const own = this.commitsIn.get(input.worktreePath);
    return input.commits.filter((sha) => (own ? !own.includes(sha) : this.absent.has(sha)));
  }

  dirty: string[] = [];
  /** Uncommitted files of each worktree; a worktree left out has `dirty`. */
  dirtyIn = new Map<string, string[]>();

  async uncommitted(worktreePath: string): Promise<string[]> {
    return this.dirtyIn.get(worktreePath) ?? this.dirty;
  }

  /** Answer of `branchHasCommits`: true simulates a branch with commits on top of the base. */
  ahead = false;
  readonly aheadCalls: { worktreePath: string; baseBranch: string }[] = [];

  /** Worktrees whose branch has commits on top of the base, besides all of them with `ahead`. */
  aheadIn = new Set<string>();

  async branchHasCommits(input: { worktreePath: string; baseBranch: string }): Promise<boolean> {
    this.aheadCalls.push(input);
    return this.ahead || this.aheadIn.has(input.worktreePath);
  }

  changed: string[] | null = [];
  readonly changedFileCalls: { worktreePath: string; baseBranch: string }[] = [];

  async changedFiles(input: {
    worktreePath: string;
    baseBranch: string;
  }): Promise<string[] | null> {
    this.changedFileCalls.push(input);
    return this.changed;
  }

  headSha: string | null = "a".repeat(40);
  /** HEAD of each worktree; a worktree left out has `headSha`. */
  headsIn = new Map<string, string>();

  async head(worktreePath: string): Promise<string | null> {
    return this.headsIn.get(worktreePath) ?? this.headSha;
  }

  /** Answer of `onlyEvidenceBetween`: true simulates intermediate commits of evidence only. */
  evidenceOnly = false;

  async onlyEvidenceBetween(_input: {
    worktreePath: string;
    from: string;
    to: string;
  }): Promise<boolean> {
    return this.evidenceOnly;
  }
}

export type CallResult = { isError: boolean; body: Record<string, unknown> };

const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

export interface McpHarnessOptions {
  /** Real gate instead of the fake; receives the harness base. */
  testGate?: (db: LunasqDatabase) => TestGate;
  testCommand?: string;
  worktreePath?: string;
  deliverable?: "code" | "docs";
  copilotReviewers?: CopilotReviewerExecutor;
  codexReviewers?: ReviewerExecutor;
  opencodeReviewers?: ReviewerExecutor;
}

export function mcpHarness(options: McpHarnessOptions = {}) {
  const db = migratedDatabase();
  const project = insertProject(db, {
    slug: "repo",
    testCommand: options.testCommand ?? "pnpm test",
    baseBranch: "main",
  });
  const testGate = new FakeTestGate();
  const commitVerifier = new FakeCommitVerifier();
  const phaseHooks = new FakePhaseHooks();
  const taskWorkspaces = new FakeTaskWorkspaces();
  const app = createApp({
    db,
    testGate: options.testGate?.(db) ?? testGate,
    commitVerifier,
    phaseHooks,
    taskWorkspaces,
    ...(options.copilotReviewers && { copilotReviewers: options.copilotReviewers }),
    ...(options.codexReviewers && { codexReviewers: options.codexReviewers }),
    ...(options.opencodeReviewers && { opencodeReviewers: options.opencodeReviewers }),
  });

  async function connect(token?: string) {
    const client = new Client({ name: "lunasq-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      // A real fetch sends Host; the DNS rebinding validation requires it.
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("host", new URL(url).host);
        return app.fetch(new Request(url, { ...init, headers }));
      },
      ...(token === undefined ? {} : { requestInit: { headers: { [RUN_TOKEN_HEADER]: token } } }),
    });
    await client.connect(transport);
    clients.push(client);
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallResult> => {
      const result = await client.callTool({ name, arguments: args });
      const [first] = result.content as { type: string; text: string }[];
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(first?.text ?? "{}");
      } catch {
        body = { text: first?.text };
      }
      return { isError: result.isError === true, body };
    };
    return { client, call };
  }

  /** Task with a worktree in the requested state; with `approved` its example spec is left approved. */
  function task(position: Position, opts: { approved?: boolean } = {}) {
    const row = insertTask(db, project.id, {
      state: "draft",
      subState: "running",
      worktreePath: options.worktreePath ?? "/wt/tarea",
      branch: "lunasq/tarea",
    });
    if (opts.approved ?? true) {
      const specs = new SpecRepository(db);
      const submitted = specs.submit(row.id, {
        ...specContentExample(),
        deliverable: options.deliverable ?? "code",
      });
      if (!submitted.ok) throw new Error(submitted.error.message);
      const approved = specs.approve(row.id, submitted.spec.version);
      if (!approved.ok) throw new Error(approved.error.message);
    }
    setTaskPosition(db, row.id, position);
    return row;
  }

  /** Active Run of the phase with its MCP session; `ready` already called get_task_context. */
  async function session(
    phase: Phase,
    position: Position,
    opts: { approved?: boolean; agentKind?: "claude" | "copilot" | "codex" | "opencode" } = {},
  ) {
    const t = task(position, opts);
    const run = insertRun(db, t.id, { phase, agentKind: opts.agentKind ?? "claude" });
    // In verification, the task arrives with the submit_for_verification gate green at its HEAD.
    if (phase === "verify") gated(t.id, commitVerifier.headSha);
    const { call } = await connect(run.runToken);
    return { task: t, run, call };
  }

  /**
   * Records a green submit_for_verification gate on `headSha`, of `repository` if given, in the
   * implementation Run `runId`.
   */
  function gated(
    taskId: string,
    headSha: string | null,
    repository?: string,
    runId = "run-implementacion",
  ) {
    appendEvent(db, {
      taskId,
      type: TEST_GATE_EXECUTED,
      actor: "system",
      payload: {
        runId,
        trigger: "submit_for_verification",
        ...(repository !== undefined && { repository }),
        command: "pnpm test",
        headSha,
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        passed: true,
        output: "",
        error: null,
      },
    });
  }

  async function ready(
    phase: Phase,
    position: Position,
    opts: { approved?: boolean; agentKind?: "claude" | "copilot" | "codex" | "opencode" } = {},
  ) {
    const s = await session(phase, position, opts);
    const context = await s.call("get_task_context");
    if (context.isError) throw new Error(JSON.stringify(context.body));
    return s;
  }

  const taskOf = (taskId: string) => new TaskRepository(db).get(taskId);

  const subagents = new RunSubagentRepository(db);
  /** Records, like the SubagentStart and SubagentStop hooks, a finished execution per reviewer. */
  function reviewersRan(runId: string, names: readonly string[]) {
    for (const name of names) {
      const ref = { agentId: `${name}-${runId}`, agentType: name };
      subagents.recordStart(runId, ref);
      subagents.recordStop(runId, ref);
    }
  }

  /** Example verdict with the reviewers that report `ran` recorded in the Run's hooks. */
  function verdictFor(
    example: "verification-pass" | "verification-reject",
    run: { id: string; taskId: string },
  ) {
    const handoff = handoffFor(example, run);
    const reviewers = handoff.body.reviewers as Record<string, { status: string }>;
    reviewersRan(
      run.id,
      Object.keys(reviewers).filter((name) => reviewers[name]?.status === "ran"),
    );
    return handoff;
  }

  return {
    db,
    project,
    app,
    testGate,
    commitVerifier,
    phaseHooks,
    taskWorkspaces,
    connect,
    task,
    session,
    ready,
    gated,
    taskOf,
    reviewersRan,
    verdictFor,
  };
}
