// In-memory LunasQ API for the front end tests. It answers the same routes and shapes as
// packages/server (typed with Json<T> from @lunasq/schemas) and lets you simulate what the
// scheduler and the agents do: transitions, Runs, specs, usage, evidence, questions and blocks. It validates
// and rejects like the server (TaskCreate, 422 for references, 409 from the gate and the state
// machine, 409 for already answered questions).

import type {
  Actor,
  AgentProfile,
  AgentProviderSettings as AgentProviderSettingsValue,
  BlockedAgent,
  EventView,
  EvidenceSource,
  Phase,
  PhaseInstruction,
  Project,
  ProjectHooksView,
  ProjectRepository,
  Question,
  QueueEntry,
  RunView,
  Spec,
  SpecContent,
  SubState,
  Task,
  TaskHold,
  TaskRepository,
  TaskState,
  TaskUsage,
  UsageTotals,
} from "@lunasq/schemas";
import {
  AgentProfileCreate,
  AgentProfileUpdate,
  AgentProviderPatch,
  AgentProviderSettings,
  ConcurrencySettings,
  type HookExecutionView,
  InstructionUpdate,
  MAX_TASK_INSTRUCTIONS,
  PhaseInstructionInput,
  PROFILE_COLORS,
  PROFILE_ICONS,
  ProjectCreate,
  type ProjectRepositoryInput,
  ProjectUpdate,
  QuestionAnswer,
  SpecEditAndApprove,
  SpecRequestChanges,
  TaskCreate,
  VerificationSettings,
} from "@lunasq/schemas";
import type { Json } from "../src/lib/api.ts";

const EMPTY: UsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: null,
};

export const SPEC_CONTENT: SpecContent = {
  deliverable: "code",
  domainModel: {
    boundedContext: "Autenticación",
    glossary: [{ term: "Sesión", definition: "Login vigente" }],
    aggregates: [{ name: "Usuario", entities: ["Sesión"] }],
    invariants: [],
    events: [],
  },
  requirements: ["El usuario inicia sesión con email"],
  criteria: [{ id: "AC-1", given: "un usuario", when: "inicia sesión", outcome: "entra" }],
  taskList: [{ id: "T-1", title: "Formulario de login", criterionIds: ["AC-1"] }],
};

type Request = { method: string; path: string; body: unknown };

/** A repository of a project for addProject; each call is a different checkout. */
export function projectRepository(
  overrides: Partial<Json<ProjectRepository>> = {},
): Json<ProjectRepository> {
  const id = uuid();
  return {
    id,
    slug: "demo",
    provider: "github",
    remote: "sergiowero/demo",
    baseBranch: "main",
    localPath: `/repos/demo-${id.slice(-6)}`,
    testCommand: null,
    bootstrap: null,
    ...overrides,
  };
}

/** A repository of a task for addTask: by default without worktree or PR. */
export function taskRepository(
  overrides: Partial<Json<TaskRepository>> = {},
): Json<TaskRepository> {
  return {
    repositoryId: uuid(),
    slug: "demo",
    worktreePath: null,
    prUrl: null,
    prState: null,
    ...overrides,
  };
}

const conflict = (
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): [number, unknown] => [409, { error, message, ...extra }];

/** Validates like the server (`invalidInput`): 400 with the schema's issues, or the data. */
function validate<T>(
  schema: {
    safeParse: (
      body: unknown,
    ) =>
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  body: unknown,
): { ok: true; data: T } | { ok: false; response: [number, unknown] } {
  const parsed = schema.safeParse(body);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issues = parsed.error.issues.map((i) => ({ path: i.path.map(String), message: i.message }));
  return { ok: false, response: [400, { error: "invalid_input", issues }] };
}

let seq = 0;
const uuid = () => {
  seq += 1;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
};

export class FakeApi {
  readonly projects: Json<Project>[] = [];
  readonly profiles: Json<AgentProfile>[] = [];
  /** What GET /api/tasks/:id/hold answers per task; without an entry, the task is not held. */
  readonly holds = new Map<string, Json<TaskHold>>();
  readonly tasks: Json<Task>[] = [];
  readonly edges: { taskId: string; dependsOnId: string }[] = [];
  /** Phase instructions per task, oldest first. */
  readonly instructions = new Map<string, Json<PhaseInstruction>[]>();
  /** If set, the instruction routes (POST, PATCH, DELETE) answer this error. */
  instructionsError: { status: number; error: string; message: string } | null = null;
  readonly runs: Json<RunView>[] = [];
  readonly events: Json<EventView>[] = [];
  readonly specs: Json<Spec>[] = [];
  readonly usage = new Map<string, Json<TaskUsage>>();
  readonly evidence = new Map<string, string>();
  /** Evidence source per task; without an entry, the worktree. */
  readonly evidenceSource = new Map<string, EvidenceSource>();
  /**
   * Base branch hooks per repository id (or per project id, for any of its repositories); without
   * an entry, GET .../hooks answers 502 as if offline.
   */
  readonly hooks = new Map<string, Json<ProjectHooksView>>();
  readonly hookExecutions: Json<HookExecutionView>[] = [];
  /** If true, GET .../hooks/executions answers 500. */
  hookExecutionsFail = false;
  /** Tasks whose GET .../runs answers 500. */
  readonly runsFail = new Set<string>();
  /** If set, GET .../runs does not answer until the promise resolves (pending query). */
  runsGate: Promise<void> | null = null;
  /** If true, GET /api/agent-profiles answers 500. */
  profilesFail = false;
  /** If set, GET /api/agent-profiles does not answer until the promise resolves (pending query). */
  profilesGate: Promise<void> | null = null;
  readonly requests: Request[] = [];
  readonly questions: Json<Question>[] = [];
  /** What the RunWatcher would answer: the agents blocked now. */
  blocked: Json<BlockedAgent>[] = [];
  /** Agent names the UI asked to focus in herdr. */
  readonly focused: string[] = [];
  /** If set, `POST /api/blocked/:runId/focus` and `POST /api/runs/:runId/focus` answer this herdr error. */
  focusError: { status: number; error: string; message: string } | null = null;
  /** Saved enabled providers; all by default, like the server without configuration. */
  providers: AgentProviderSettingsValue = {
    claude: true,
    copilot: true,
    codex: true,
    opencode: true,
  };
  /** If set, PUT /api/settings/providers answers this error. */
  providersError: { status: number; error: string; message: string } | null = null;
  /** If true, GET /api/settings/providers answers 500. */
  providersReadFails = false;
  /** Runs after saving a PUT and before answering it: simulates a change from another tab. */
  afterProvidersPut: (() => void) | null = null;
  /** If set, the providers PUT waits for this promise before answering. */
  holdProvidersPut: Promise<void> | null = null;
  /** Saved global limit; 5 by default, like the server without configuration. */
  concurrency = { globalConcurrency: 5 };
  /** If set, PUT /api/settings/concurrency answers this error. */
  concurrencyError: { status: number; error: string; message: string } | null = null;
  /** If true, GET /api/settings/concurrency answers 500. */
  concurrencyReadFails = false;
  /** If set, the concurrency PUT waits for this promise before answering. */
  holdConcurrencyPut: Promise<void> | null = null;
  /** Saved global iteration cap; 5 by default, like the server without configuration. */
  verification = { maxVerificationIterations: 5 };
  /** If set, PUT /api/settings/verification answers this error. */
  verificationError: { status: number; error: string; message: string } | null = null;
  /** If true, GET /api/settings/verification answers 500. */
  verificationReadFails = false;
  /** If set, the verification PUT waits for this promise before answering. */
  holdVerificationPut: Promise<void> | null = null;
  /** If the agent that asked is still alive: the answer goes to the pane; if not, to a new Run. */
  agentAlive = false;
  /** If set, GET /api/queue answers this as is. */
  queue: Json<QueueEntry>[] | null = null;
  private clock = Date.parse("2026-10-29T10:00:00Z");
  private eventId = 0;

  now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  /** The profile that projects created with `addProject` select for every phase by default. */
  defaultProfile(): Json<AgentProfile> {
    return this.profiles[0] ?? this.addProfile({ name: "Default" });
  }

  addProfile(overrides: Partial<Json<AgentProfile>> = {}): Json<AgentProfile> {
    const at = this.now();
    const profile: Json<AgentProfile> = {
      id: uuid(),
      name: `perfil-${seq}`,
      models: [{ kind: "claude", model: "sonnet", args: [] }],
      icon: "bot",
      color: "blue",
      createdAt: at,
      updatedAt: at,
      ...overrides,
    };
    this.profiles.push(profile);
    return profile;
  }

  addProject(overrides: Partial<Json<Project>> = {}): Json<Project> {
    const at = this.now();
    const profileId = overrides.agentProfiles ? null : this.defaultProfile().id;
    const project: Json<Project> = {
      id: uuid(),
      name: `proyecto-${seq}`,
      repositories: [projectRepository()],
      agentProfiles: {
        refine: profileId,
        implement: profileId,
        verify: profileId,
        deliver: profileId,
      },
      limits: {},
      icon: null,
      color: null,
      createdAt: at,
      updatedAt: at,
      ...overrides,
    } as Json<Project>;
    this.projects.push(project);
    return project;
  }

  addTask(projectId: string, overrides: Partial<Json<Task>> = {}): Json<Task> {
    const at = this.now();
    const task: Json<Task> = {
      id: uuid(),
      number: this.tasks.length + 1,
      projectId,
      goal: "Hacer algo",
      title: null,
      tags: [],
      priority: 100,
      state: "draft",
      subState: "queued",
      verificationIteration: 0,
      verificationCycleStart: 0,
      branch: null,
      prState: null,
      repositories: [],
      riskLabel: null,
      resultKind: null,
      result: null,
      causedBy: null,
      createdAt: at,
      updatedAt: at,
      ...overrides,
    };
    this.tasks.push(task);
    this.event(task.id, "task.created", "human", { goal: task.goal });
    return task;
  }

  event(taskId: string, type: string, actor: Actor, payload: unknown = null): void {
    this.eventId += 1;
    this.events.push({ id: this.eventId, taskId, type, actor, payload, createdAt: this.now() });
  }

  /** Like the state machine: moves the task and leaves task.transitioned in the Event log. */
  transition(
    taskId: string,
    state: TaskState,
    subState: SubState | null,
    patch: Partial<Json<Task>> = {},
    command = "test",
  ): void {
    const task = this.task(taskId);
    const from = { state: task.state, subState: task.subState };
    Object.assign(task, { state, subState, updatedAt: this.now(), ...patch });
    this.event(taskId, "task.transitioned", "system", {
      command,
      from,
      to: { state, subState },
      verificationIteration: task.verificationIteration,
    });
  }

  startRun(taskId: string, phase: Phase): Json<RunView> {
    const run: Json<RunView> = {
      id: uuid(),
      taskId,
      phase,
      agentKind: "claude",
      model: "opus",
      profileId: null,
      modelIndex: null,
      modelFailed: false,
      iteration: this.task(taskId).verificationIteration,
      herdrWorkspace: "w1",
      herdrPane: `p-${seq}`,
      herdrName: `lunasq-${phase}`,
      agentSession: null,
      agentSessionSource: null,
      startedAt: this.now(),
      endedAt: null,
      result: null,
      failureReason: null,
      handoff: null,
    };
    this.runs.push(run);
    return run;
  }

  endRun(runId: string, patch: Partial<Json<RunView>>): void {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    Object.assign(run, { endedAt: this.now(), result: "success", ...patch });
  }

  addSpec(taskId: string, content: SpecContent = SPEC_CONTENT): Json<Spec> {
    const version = this.specs.filter((s) => s.taskId === taskId).length + 1;
    const spec: Json<Spec> = {
      id: uuid(),
      taskId,
      version,
      content,
      approval: "pending",
      createdBy: "agent",
      approvedBy: null,
      approvedAt: null,
      reviewComments: null,
      createdAt: this.now(),
    };
    this.specs.push(spec);
    this.event(taskId, "spec.version_created", "agent", { specId: spec.id, version });
    return spec;
  }

  /** Like `ask_human`: stores the Question and moves the task to waiting_human. */
  ask(
    taskId: string,
    question: string,
    context: string | null = null,
    options: Json<Question>["options"] = null,
  ): Json<Question> {
    const task = this.task(taskId);
    const run = this.runs.findLast((r) => r.taskId === taskId);
    const created: Json<Question> = {
      id: uuid(),
      taskId,
      runId: run?.id ?? null,
      question,
      context,
      options,
      status: "open",
      answer: null,
      answeredBy: null,
      answeredAt: null,
      createdAt: this.now(),
    };
    this.questions.push(created);
    this.event(taskId, "question.created", "agent", { questionId: created.id });
    this.transition(taskId, task.state, "waiting_human");
    return created;
  }

  /** Like the RunWatcher when herdr reports `blocked`. */
  block(run: Json<RunView>): Json<BlockedAgent> {
    const agent: Json<BlockedAgent> = {
      runId: run.id,
      taskId: run.taskId,
      phase: run.phase as BlockedAgent["phase"],
      agentName: run.herdrName ?? "agente",
      paneId: run.herdrPane ?? "p-?",
      since: this.now(),
    };
    this.blocked.push(agent);
    return agent;
  }

  task(id: string): Json<Task> {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`task ${id} does not exist`);
    return task;
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://lunasq.test");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    this.requests.push({ method, path: url.pathname + url.search, body });
    if (this.runsGate && /^\/api\/tasks\/[^/]+\/runs$/.test(url.pathname)) await this.runsGate;
    if (this.profilesGate && url.pathname === "/api/agent-profiles" && method === "GET")
      await this.profilesGate;
    if (method === "PUT" && url.pathname === "/api/settings/providers") await this.holdProvidersPut;
    if (method === "PUT" && url.pathname === "/api/settings/concurrency") {
      await this.holdConcurrencyPut;
    }
    if (method === "PUT" && url.pathname === "/api/settings/verification") {
      await this.holdVerificationPut;
    }
    if (this.profilesFail && url.pathname === "/api/agent-profiles" && method === "GET") {
      return new Response(JSON.stringify({ error: "internal" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    const [status, payload] = this.route(method, url, body);
    return new Response(status === 204 ? null : JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  };

  /** Like `runRoutes`: 404 without a Run, 409 without a pane, and only then what herdr answers. */
  private focusRun(id: string | undefined, sub: string | undefined): [number, unknown] {
    const run = this.runs.find((r) => r.id === id);
    if (sub !== "focus" || !run) return [404, { error: "not_found" }];
    if (!run.herdrPane || !run.herdrName) {
      return [409, { error: "no_pane", message: "the Run has no herdr pane" }];
    }
    if (this.focusError) {
      const { status, ...error } = this.focusError;
      return [status, error];
    }
    this.focused.push(run.herdrName);
    return [204, null];
  }

  private providerSettings(method: string, body: unknown): [number, unknown] {
    if (method === "GET") {
      if (this.providersReadFails) return [500, { error: "internal", message: "no connection" }];
      return [200, this.providers];
    }
    if (method !== "PUT") return [404, { error: "not_found" }];
    if (this.providersError) {
      const { status, ...error } = this.providersError;
      return [status, error];
    }
    const input = validate(AgentProviderPatch, body);
    if (!input.ok) return input.response;
    this.providers = AgentProviderSettings.parse({
      ...this.providers,
      ...Object.fromEntries(Object.entries(input.data).filter(([, v]) => v !== undefined)),
    });
    const saved = { ...this.providers };
    this.afterProvidersPut?.();
    return [200, saved];
  }

  private concurrencySettings(method: string, body: unknown): [number, unknown] {
    if (method === "GET") {
      if (this.concurrencyReadFails) return [500, { error: "internal", message: "no connection" }];
      return [200, this.concurrency];
    }
    if (method !== "PUT") return [404, { error: "not_found" }];
    if (this.concurrencyError) {
      const { status, ...error } = this.concurrencyError;
      return [status, error];
    }
    const input = validate(ConcurrencySettings, body);
    if (!input.ok) return input.response;
    this.concurrency = { ...input.data };
    return [200, { ...this.concurrency }];
  }

  private verificationSettings(method: string, body: unknown): [number, unknown] {
    if (method === "GET") {
      if (this.verificationReadFails) return [500, { error: "internal", message: "no connection" }];
      return [200, this.verification];
    }
    if (method !== "PUT") return [404, { error: "not_found" }];
    if (this.verificationError) {
      const { status, ...error } = this.verificationError;
      return [status, error];
    }
    const input = validate(VerificationSettings, body);
    if (!input.ok) return input.response;
    this.verification = { ...input.data };
    return [200, { ...this.verification }];
  }

  private route(method: string, url: URL, body: unknown): [number, unknown] {
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const [resource, id, sub, version, action] = parts;
    const notFound: [number, unknown] = [404, { error: "not_found" }];

    if (resource === "agent-profiles") return this.agentProfiles(method, id, body);
    if (resource === "tasks" && sub === "hold" && method === "GET") {
      if (!this.tasks.some((t) => t.id === id)) return notFound;
      return [200, this.holds.get(id ?? "") ?? { hold: null }];
    }
    if (resource === "projects" && method === "POST" && !id) return this.createProject(body);
    if (resource === "projects" && id && method === "PATCH") return this.updateProject(id, body);
    if (resource === "projects" && id && method === "DELETE") return this.deleteProject(id);
    if (resource === "projects" && method === "GET") {
      return sub === "hooks" ? this.projectHooks(id, version, url) : [200, this.projects];
    }
    if (resource === "settings" && id === "providers") return this.providerSettings(method, body);
    if (resource === "settings" && id === "concurrency") {
      return this.concurrencySettings(method, body);
    }
    if (resource === "settings" && id === "verification") {
      return this.verificationSettings(method, body);
    }
    if (resource === "questions") return this.question(method, url, id, sub, body);
    if (resource === "blocked") {
      if (method === "GET") return [200, this.blocked];
      const agent = this.blocked.find((b) => b.runId === id);
      if (sub !== "focus" || !agent) {
        return [404, { error: "not_blocked", message: "the Run has no blocked agent" }];
      }
      if (this.focusError) {
        const { status, ...error } = this.focusError;
        return [status, error];
      }
      this.focused.push(agent.agentName);
      return [204, null];
    }
    if (resource === "runs" && method === "POST") return this.focusRun(id, sub);
    if (resource === "runs") return notFound;
    if (resource === "queue") return [200, this.queue ?? this.defaultQueue(url)];
    if (resource !== "tasks") return notFound;

    if (!id) {
      if (method === "POST") return this.create(body);
      const projectId = url.searchParams.get("projectId");
      return [200, this.tasks.filter((t) => !projectId || t.projectId === projectId)];
    }
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return notFound;
    switch (sub) {
      case undefined:
        return [200, this.detail(task)];
      case "instructions":
        return this.instructionRoute(task, method, version, body);
      case "cancel":
        if (task.state === "completed" || task.state === "cancelled") {
          return conflict("invalid_transition", `the task is already ${task.state}`);
        }
        this.transition(id, "cancelled", null);
        return [200, this.detail(task)];
      case "pause":
        if (!["draft", "refined", "in_progress", "verification"].includes(task.state)) {
          return conflict("invalid_transition", `pause does not apply from ${task.state}`);
        }
        this.transition(id, "paused", null, {}, "pause");
        return [200, this.detail(task)];
      case "resume": {
        if (task.state !== "needs_human" && task.state !== "paused") {
          return conflict("invalid_transition", `the task is ${task.state}`);
        }
        const entered = task.state;
        const origin = this.events
          .filter((e) => e.taskId === id && e.type === "task.transitioned")
          .map((e) => e.payload as { from: { state: TaskState }; to: { state: TaskState } })
          .findLast((p) => p.to.state === entered)?.from.state;
        if (!origin) return conflict("no_escalation_found", `task ${id} has no escalation`);
        this.transition(id, origin, origin === "refined" ? null : "queued", {}, "resume");
        return [200, this.detail(task)];
      }
      case "dependencies":
        if (method === "PUT") return this.addDependency(task, version);
        if (method === "DELETE") return this.removeDependency(task, version);
        return [
          200,
          { dependsOn: this.links(id, "dependsOn"), dependents: this.links(id, "dependents") },
        ];
      case "runs":
        if (this.runsFail.has(id)) return [500, { error: "internal" }];
        return [200, this.runs.filter((r) => r.taskId === id)];
      case "events":
        return [200, this.events.filter((e) => e.taskId === id)];
      case "usage":
        return [200, this.usage.get(id) ?? { total: EMPTY, byRun: [] }];
      case "evidence": {
        const markdown = this.evidence.get(id);
        if (markdown === undefined) return [404, { error: "evidence_not_found" }];
        const source = this.evidenceSource.get(id) ?? "worktree";
        const file = `lunasq/tasks/${id}.md`;
        const worktree = task.repositories[0]?.worktreePath ?? null;
        const path =
          source === "worktree" ? `${worktree}/${file}` : `origin/${task.branch}:${file}`;
        return [200, { source, path, markdown }];
      }
      case "specs":
        return this.spec(task, method, Number(version), action, body);
      default:
        return notFound;
    }
  }

  private projectHooks(
    projectId: string | undefined,
    rest: string | undefined,
    url: URL,
  ): [number, unknown] {
    if (!projectId || !this.projects.some((p) => p.id === projectId)) {
      return [404, { error: "not_found" }];
    }
    if (rest === "executions") {
      if (this.hookExecutionsFail) return [500, { error: "internal" }];
      const tasks = new Set(this.tasks.filter((t) => t.projectId === projectId).map((t) => t.id));
      // Like TaskViewRepository.hookExecutions: the most recent of each task per script, and at
      // most `limit` tasks per point and script.
      const limit = Number(url.searchParams.get("limit") ?? 10);
      const perHook = new Map<string, number>();
      const seen = new Set<string>();
      const rows = [...this.hookExecutions]
        .filter((e) => tasks.has(e.taskId))
        .sort((a, b) => b.eventId - a.eventId)
        .filter((e) => {
          const key = `${e.point}/${e.script}`;
          if (seen.has(`${e.taskId}/${key}`)) return false;
          seen.add(`${e.taskId}/${key}`);
          const n = (perHook.get(key) ?? 0) + 1;
          perHook.set(key, n);
          return n <= limit;
        });
      return [200, rows];
    }
    // `?repository=<id>`: an id of another project is not found; the listing is per repository.
    const project = this.projects.find((p) => p.id === projectId);
    const repositoryId = url.searchParams.get("repository");
    const repository = repositoryId
      ? project?.repositories.find((r) => r.id === repositoryId)
      : project?.repositories[0];
    if (!repository) return [404, { error: "not_found", message: `repository ${repositoryId}` }];
    const hooks = this.hooks.get(repository.id) ?? this.hooks.get(projectId);
    return hooks
      ? [200, hooks]
      : [502, { error: "hooks_unavailable", message: "the base branch could not be read" }];
  }

  private question(
    method: string,
    url: URL,
    id: string | undefined,
    sub: string | undefined,
    body: unknown,
  ): [number, unknown] {
    if (!id) {
      const status = url.searchParams.get("status");
      return [200, this.questions.filter((q) => !status || q.status === status)];
    }
    const question = this.questions.find((q) => q.id === id);
    if (method === "GET") return question ? [200, question] : [404, { error: "not_found" }];
    if (sub !== "answer") return [404, { error: "not_found" }];
    // Like the server: first the body, then the question.
    const input = validate(QuestionAnswer, body);
    if (!input.ok) return input.response;
    if (!question) return [404, { error: "not_found" }];
    const answer = input.data.answer;
    if (question.status !== "open") {
      return conflict("not_open", `the question is already ${question.status}`);
    }
    const task = this.task(question.taskId);
    if (task.subState !== "waiting_human") {
      return conflict("task_not_waiting", "the task no longer waits for an answer");
    }
    const delivery = this.agentAlive ? "pane" : "new_run";
    Object.assign(question, {
      status: "answered",
      answer: answer.trim(),
      answeredBy: "human",
      answeredAt: this.now(),
    });
    this.event(task.id, "question.answered", "human", { questionId: id, delivery });
    this.transition(task.id, task.state, delivery === "pane" ? "running" : "queued");
    return [200, { question, delivery }];
  }

  private createProject(body: unknown): [number, unknown] {
    const parsed = ProjectCreate.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.map(String),
        message: i.message,
      }));
      return [400, { error: "invalid_input", issues }];
    }
    const input = parsed.data;
    const taken = this.uniqueConflict(undefined, input.name, input.repositories);
    if (taken) return taken;
    const missing = this.missingProfiles(input.agentProfiles);
    if (missing.length > 0) return this.profileNotFound(missing);
    const { agentProfiles, repositories, ...rest } = input;
    return [
      201,
      this.addProject({
        ...rest,
        repositories: repositories.map((repo) => this.storedRepository(repo)),
        // The schema defaults every unselected phase to null: unassigned.
        agentProfiles,
      } as Partial<Json<Project>>),
    ];
  }

  private updateProject(id: string, body: unknown): [number, unknown] {
    const project = this.projects.find((p) => p.id === id);
    if (!project) return [404, { error: "not_found" }];
    const parsed = ProjectUpdate.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.map(String),
        message: i.message,
      }));
      return [400, { error: "invalid_input", issues }];
    }
    const { agentProfiles, repositories, ...rest } = parsed.data;
    const missing = this.missingProfiles(agentProfiles);
    if (missing.length > 0) return this.profileNotFound(missing);
    const taken = this.uniqueConflict(id, rest.name, repositories ?? []);
    if (taken) return taken;
    if (repositories) {
      // Like the server: the list replaces the set; an unknown id is 400 and removing a repository
      // a task works in is 409.
      const unknown = repositories.find(
        (repo) => repo.id !== undefined && !project.repositories.some((r) => r.id === repo.id),
      );
      if (unknown) {
        return [
          400,
          {
            error: "repository_not_found",
            message: `repository ${unknown.id} is not one of the project's`,
          },
        ];
      }
      const kept = new Set(repositories.flatMap((repo) => (repo.id ? [repo.id] : [])));
      const removed = project.repositories.filter((r) => !kept.has(r.id)).map((r) => r.id);
      const inUse = this.tasks.some((task) =>
        task.repositories.some((r) => removed.includes(r.repositoryId)),
      );
      if (inUse) {
        return conflict("repository_in_use", "a repository that tasks work in cannot be removed");
      }
      project.repositories = repositories.map((repo) => this.storedRepository(repo));
    }
    Object.assign(project, rest, {
      agentProfiles: { ...project.agentProfiles, ...agentProfiles },
      updatedAt: this.now(),
    });
    return [200, project];
  }

  /** Name and checkouts are unique across projects (409 conflict with the field, like the server). */
  private uniqueConflict(
    projectId: string | undefined,
    name: string | undefined,
    repositories: { localPath: string }[],
  ): [number, unknown] | null {
    const others = this.projects.filter((p) => p.id !== projectId);
    if (name !== undefined && others.some((p) => p.name === name)) {
      return conflict("conflict", "a project with that name already exists", { field: "name" });
    }
    const paths = new Set(others.flatMap((p) => p.repositories.map((r) => r.localPath)));
    if (repositories.some((repo) => paths.has(repo.localPath))) {
      return conflict("conflict", "a project with that localPath already exists", {
        field: "localPath",
      });
    }
    return null;
  }

  private storedRepository(repo: ProjectRepositoryInput): Json<ProjectRepository> {
    return projectRepository({
      ...(repo.id !== undefined && { id: repo.id }),
      slug: repo.slug,
      provider: repo.provider ?? "github",
      remote: repo.remote,
      baseBranch: repo.baseBranch,
      localPath: repo.localPath,
      testCommand: repo.testCommand ?? null,
      bootstrap: repo.bootstrap ?? null,
    });
  }

  private missingProfiles(
    selected: Partial<Record<Phase, string | null | undefined>> | undefined,
  ): Phase[] {
    return (Object.entries(selected ?? {}) as [Phase, string | null][])
      .filter(([, id]) => id !== null && !this.profiles.some((p) => p.id === id))
      .map(([phase]) => phase);
  }

  private profileNotFound(phases: Phase[]): [number, unknown] {
    return [
      400,
      {
        error: "profile_not_found",
        phases,
        message: `profile not found for: ${phases.join(", ")}`,
      },
    ];
  }

  /** The projects (and phases) that select a profile. */
  private profileUsage(profileId: string) {
    return this.projects
      .map((p) => ({
        id: p.id,
        name: p.name,
        phases: (Object.entries(p.agentProfiles) as [Phase, string | null][])
          .filter(([, id]) => id === profileId)
          .map(([phase]) => phase),
      }))
      .filter((p) => p.phases.length > 0);
  }

  private agentProfiles(method: string, id: string | undefined, body: unknown): [number, unknown] {
    if (!id) {
      if (method === "GET") return [200, this.profiles];
      if (method !== "POST") return [404, { error: "not_found" }];
      const input = validate(AgentProfileCreate, body);
      if (!input.ok) return input.response;
      if (this.profiles.some((p) => p.name === input.data.name)) {
        return [
          400,
          {
            error: "invalid_input",
            issues: [{ path: ["name"], message: "a profile with that name already exists" }],
          },
        ];
      }
      // Like the server: a missing icon or color is drawn at random from the sets.
      const { icon, color, ...rest } = input.data;
      return [
        201,
        this.addProfile({
          ...(rest as Partial<Json<AgentProfile>>),
          icon: icon ?? (PROFILE_ICONS[Math.floor(Math.random() * PROFILE_ICONS.length)] as never),
          color:
            color ?? (PROFILE_COLORS[Math.floor(Math.random() * PROFILE_COLORS.length)] as never),
        }),
      ];
    }
    const profile = this.profiles.find((p) => p.id === id);
    if (!profile) return [404, { error: "not_found" }];
    if (method === "GET") return [200, profile];
    if (method === "PATCH") {
      const input = validate(AgentProfileUpdate, body);
      if (!input.ok) return input.response;
      Object.assign(profile, input.data, { updatedAt: this.now() });
      return [200, profile];
    }
    if (method === "DELETE") {
      const projects = this.profileUsage(id);
      if (projects.length > 0) {
        return conflict("profile_in_use", "the profile is selected by projects", { projects });
      }
      this.profiles.splice(this.profiles.indexOf(profile), 1);
      return [204, null];
    }
    return [404, { error: "not_found" }];
  }

  private deleteProject(id: string): [number, unknown] {
    const index = this.projects.findIndex((p) => p.id === id);
    if (index < 0) return [404, { error: "not_found" }];
    if (this.tasks.some((t) => t.projectId === id)) {
      return conflict("has_tasks", "el proyecto tiene tareas");
    }
    this.projects.splice(index, 1);
    return [204, null];
  }

  private create(body: unknown): [number, unknown] {
    const parsed = TaskCreate.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.map(String),
        message: i.message,
      }));
      return [400, { error: "invalid_input", issues }];
    }
    const input = parsed.data;
    if (!this.projects.some((p) => p.id === input.projectId)) {
      return [422, { error: "project_not_found", message: "no existe el proyecto" }];
    }
    if (input.dependsOn.some((id) => !this.tasks.some((t) => t.id === id))) {
      return [422, { error: "dependency_not_found", message: "the dependency does not exist" }];
    }
    const task = this.addTask(input.projectId, {
      goal: input.goal,
      tags: input.tags,
      priority: input.priority,
    });
    for (const dependsOnId of input.dependsOn) this.edges.push({ taskId: task.id, dependsOnId });
    for (const instruction of input.instructions) this.pushInstruction(task.id, instruction);
    return [201, this.detail(task)];
  }

  private detail(task: Json<Task>) {
    return { ...task, instructions: this.instructions.get(task.id) ?? [] };
  }

  private pushInstruction(
    taskId: string,
    input: { phase: PhaseInstruction["phase"]; text: string },
  ): Json<PhaseInstruction> {
    const instruction = { id: uuid(), ...input };
    this.instructions.set(taskId, [...(this.instructions.get(taskId) ?? []), instruction]);
    this.event(taskId, "task.instruction_added", "human", {
      instructionId: instruction.id,
      ...input,
    });
    return instruction;
  }

  /** Like the server: add (201), edit (200) and remove (204) in any state; 404 for foreign ids. */
  private instructionRoute(
    task: Json<Task>,
    method: string,
    instructionId: string | undefined,
    body: unknown,
  ): [number, unknown] {
    if (this.instructionsError) {
      const { status, ...error } = this.instructionsError;
      return [status, error];
    }
    const list = this.instructions.get(task.id) ?? [];
    if (method === "POST" && !instructionId) {
      const input = validate(PhaseInstructionInput, body);
      if (!input.ok) return input.response;
      if (list.length >= MAX_TASK_INSTRUCTIONS) {
        return conflict("instruction_limit", "the task already has 50 instructions");
      }
      return [201, this.pushInstruction(task.id, input.data)];
    }
    const current = list.find((i) => i.id === instructionId);
    if (!current) return [404, { error: "not_found" }];
    if (method === "PATCH") {
      const patch = validate(InstructionUpdate, body);
      if (!patch.ok) return patch.response;
      const next = {
        ...current,
        ...(patch.data.phase && { phase: patch.data.phase }),
        ...(patch.data.text && { text: patch.data.text }),
      };
      this.instructions.set(
        task.id,
        list.map((i) => (i.id === current.id ? next : i)),
      );
      this.event(task.id, "task.instruction_updated", "human", {
        instructionId: current.id,
        from: current,
        to: patch.data,
      });
      return [200, next];
    }
    if (method === "DELETE") {
      this.instructions.set(
        task.id,
        list.filter((i) => i.id !== current.id),
      );
      this.event(task.id, "task.instruction_removed", "human", {
        instructionId: current.id,
        phase: current.phase,
      });
      return [204, null];
    }
    return [404, { error: "not_found" }];
  }

  private spec(
    task: Json<Task>,
    method: string,
    version: number,
    action: string | undefined,
    body: unknown,
  ): [number, unknown] {
    const versions = this.specs.filter((s) => s.taskId === task.id);
    if (Number.isNaN(version)) return [200, versions];
    // Like the server: on a POST the body is validated before looking up the version.
    const input =
      method !== "POST"
        ? null
        : action === "edit-and-approve"
          ? validate(SpecEditAndApprove, body)
          : action === "request-changes"
            ? validate(SpecRequestChanges, body)
            : null;
    if (input && !input.ok) return input.response;
    const spec = versions.find((s) => s.version === version);
    if (!spec) return [404, { error: "not_found" }];
    if (method === "GET" && action === "diff") {
      const previous = versions.find((s) => s.version === version - 1);
      const added = previous ? [] : spec.content.criteria;
      return [
        200,
        {
          from: previous?.version ?? null,
          to: version,
          identical: false,
          changes: {
            domainModel: {
              boundedContext: null,
              glossary: { added: [], removed: [], changed: [] },
              aggregates: { added: [], removed: [], changed: [] },
              invariants: { added: [], removed: [] },
              events: { added: [], removed: [], changed: [] },
            },
            requirements: {
              added: previous ? [] : spec.content.requirements,
              removed: [],
            },
            criteria: { added, removed: [], changed: [] },
            taskList: { added: previous ? [] : spec.content.taskList, removed: [], changed: [] },
          },
        },
      ];
    }
    if (method === "GET") return [200, spec];
    const latest = versions.at(-1)?.version;
    if (version !== latest) {
      return conflict("stale_version", `version ${version} was superseded by ${latest}`);
    }
    if (spec.approval !== "pending") {
      return conflict("spec_not_pending", `version ${version} is already ${spec.approval}`);
    }
    if (task.state !== "refined") {
      return conflict("invalid_transition", `the task is ${task.state}, not refined`);
    }
    if (action === "approve") {
      Object.assign(spec, { approval: "approved", approvedBy: "human", approvedAt: this.now() });
      this.event(task.id, "spec.approved", "human", { specId: spec.id, version });
      this.transition(task.id, "in_progress", "queued");
      return [200, { spec, task }];
    }
    if (action === "edit-and-approve") {
      const { content } = (input?.ok ? input.data : body) as { content: SpecContent };
      const edited = this.addSpec(task.id, content);
      Object.assign(edited, {
        createdBy: "human",
        approval: "approved",
        approvedBy: "human",
        approvedAt: this.now(),
      });
      this.event(task.id, "spec.approved", "human", { specId: edited.id, version: edited.version });
      this.transition(task.id, "in_progress", "queued");
      return [200, { spec: edited, task }];
    }
    if (action === "request-changes") {
      const { comments } = (input?.ok ? input.data : body) as { comments: string };
      Object.assign(spec, { approval: "changes_requested", reviewComments: comments });
      this.event(task.id, "spec.changes_requested", "human", { version, comments });
      this.transition(task.id, "draft", "queued");
      return [200, { spec, task }];
    }
    return [404, { error: "not_found" }];
  }

  /** Like TaskRepository.addDependency: only in draft, without canceled ones or cycles; idempotent. */
  private addDependency(task: Json<Task>, dependsOnId = ""): [number, unknown] {
    if (this.edges.some((e) => e.taskId === task.id && e.dependsOnId === dependsOnId)) {
      return [200, { created: false }];
    }
    if (task.state !== "draft") {
      return conflict("task_not_draft", `task ${task.id} is ${task.state}`);
    }
    const target = this.tasks.find((t) => t.id === dependsOnId);
    if (!target)
      return [422, { error: "dependency_not_found", message: "the task does not exist" }];
    if (target.state === "cancelled") {
      return conflict("dependency_cancelled", `task ${dependsOnId} is cancelled`);
    }
    if (dependsOnId === task.id || this.dependsOnTransitively(dependsOnId, task.id)) {
      return conflict("cycle", "la arista cierra un ciclo", { cycle: [task.id, dependsOnId] });
    }
    this.edges.push({ taskId: task.id, dependsOnId });
    this.event(task.id, "task.dependency_added", "human", {
      dependsOnId,
      crossProject: task.projectId !== target.projectId,
    });
    return [201, { created: true }];
  }

  private removeDependency(task: Json<Task>, dependsOnId = ""): [number, unknown] {
    const index = this.edges.findIndex(
      (e) => e.taskId === task.id && e.dependsOnId === dependsOnId,
    );
    if (index < 0) return [404, { error: "not_found" }];
    this.edges.splice(index, 1);
    this.event(task.id, "task.dependency_removed", "human", { dependsOnId });
    return [204, null];
  }

  private dependsOnTransitively(from: string, target: string, seen = new Set<string>()): boolean {
    if (seen.has(from)) return false;
    seen.add(from);
    return this.edges
      .filter((e) => e.taskId === from)
      .some(
        (e) => e.dependsOnId === target || this.dependsOnTransitively(e.dependsOnId, target, seen),
      );
  }

  private links(id: string, side: "dependsOn" | "dependents") {
    const ids = this.edges
      .filter((e) => (side === "dependsOn" ? e.taskId === id : e.dependsOnId === id))
      .map((e) => (side === "dependsOn" ? e.dependsOnId : e.taskId));
    const self = this.task(id);
    return ids.map((otherId) => {
      const other = this.task(otherId);
      return {
        taskId: other.id,
        number: other.number,
        projectId: other.projectId,
        goal: other.goal,
        title: other.title,
        state: other.state,
        prState: other.prState,
        crossProject: other.projectId !== self.projectId,
        createdAt: other.createdAt,
      };
    });
  }

  /** Simple queue: live ones, the ready set (queued in a phase with an agent) first by priority. */
  private defaultQueue(url: URL): Json<QueueEntry>[] {
    const projectId = url.searchParams.get("projectId");
    const live = this.tasks.filter(
      (t) =>
        (!projectId || t.projectId === projectId) &&
        t.state !== "completed" &&
        t.state !== "cancelled",
    );
    const isReady = (t: Json<Task>) =>
      ["draft", "in_progress", "verification"].includes(t.state) && t.subState === "queued";
    const entry = (t: Json<Task>): Json<QueueEntry> => {
      const usage = this.usage.get(t.id)?.total ?? EMPTY;
      return isReady(t)
        ? { task: t, ready: true, score: t.priority, effectivePriority: t.priority, usage }
        : { task: t, ready: false, score: null, effectivePriority: null, usage };
    };
    return [
      ...live.filter(isReady).sort((a, b) => b.priority - a.priority),
      ...live.filter((t) => !isReady(t)),
    ].map(entry);
  }
}
