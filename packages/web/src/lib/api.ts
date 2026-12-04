// LunasQ API client. The types come from @lunasq/schemas; over JSON the dates arrive
// as ISO strings, so each response is typed with Json<T>.
import type {
  AgentProfile,
  AgentProfileCreate,
  AgentProfileUpdate,
  AgentProviderPatch,
  AgentProviderSettings,
  BlockedAgent,
  ConcurrencySettings,
  EventView,
  HookExecutionView,
  InstructionUpdate,
  PhaseInstruction,
  PhaseInstructionInput,
  Project,
  ProjectCreate,
  ProjectHooksView,
  ProjectUpdate,
  Question,
  QuestionDelivery,
  QueueEntry,
  RunView,
  Spec,
  SpecContent,
  SpecDiff,
  Task,
  TaskCreate,
  TaskDependencies,
  TaskDetail,
  TaskEvidence,
  TaskHold,
  TaskUsage,
  VerificationSettings,
} from "@lunasq/schemas";

export type Json<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Json<U>[]
    : T extends object
      ? { [K in keyof T]: Json<T[K]> }
      : T;

export type ApiIssue = { path: string[]; message: string };

/**
 * The hooks listing names the repository (slug) whose base branch it was read from. Optional
 * here so the UI also works with a server that does not send it yet.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: ApiIssue[];
  /** The whole error body, for the codes that carry data (profile_in_use lists the projects). */
  readonly body: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    issues: ApiIssue[] = [],
    body: Record<string, unknown> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.issues = issues;
    this.body = body;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<Json<T>> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (res.status === 204) return undefined as Json<T>;
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof body.error === "string" ? body.error : "http_error";
    const message = typeof body.message === "string" ? body.message : `${res.status} ${code}`;
    throw new ApiError(
      res.status,
      code,
      message,
      (body.issues as ApiIssue[] | undefined) ?? [],
      body,
    );
  }
  return body as Json<T>;
}

const post = <T>(path: string, body: unknown = {}) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body) });

const task = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;

export type SpecResponse = { spec: Json<Spec>; task: Json<Task> };
export type AnswerResponse = { question: Json<Question>; delivery: QuestionDelivery };

export const api = {
  projects: () => request<Project[]>("/api/projects"),
  queue: (projectId?: string) =>
    request<QueueEntry[]>(
      projectId ? `/api/queue?projectId=${encodeURIComponent(projectId)}` : "/api/queue",
    ),
  tasks: (projectId?: string) =>
    request<Task[]>(
      projectId ? `/api/tasks?projectId=${encodeURIComponent(projectId)}` : "/api/tasks",
    ),
  projectHooks: (projectId: string, repositoryId?: string) =>
    request<ProjectHooksView>(
      `/api/projects/${encodeURIComponent(projectId)}/hooks${
        repositoryId ? `?repository=${encodeURIComponent(repositoryId)}` : ""
      }`,
    ),
  hookExecutions: (projectId: string) =>
    request<HookExecutionView[]>(`/api/projects/${encodeURIComponent(projectId)}/hooks/executions`),
  task: (id: string) => request<TaskDetail>(task(id)),
  dependencies: (id: string) => request<TaskDependencies>(`${task(id)}/dependencies`),
  runs: (id: string) => request<RunView[]>(`${task(id)}/runs`),
  events: (id: string) => request<EventView[]>(`${task(id)}/events`),
  usage: (id: string) => request<TaskUsage>(`${task(id)}/usage`),
  /** null while the task has no evidence file. */
  evidence: async (id: string): Promise<Json<TaskEvidence> | null> => {
    try {
      return await request<TaskEvidence>(`${task(id)}/evidence`);
    } catch (error) {
      if (error instanceof ApiError && error.code === "evidence_not_found") return null;
      throw error;
    }
  },
  specs: (id: string) => request<Spec[]>(`${task(id)}/specs`),
  specDiff: (id: string, version: number) => request<SpecDiff>(`${task(id)}/specs/${version}/diff`),
  agentProfiles: () => request<AgentProfile[]>("/api/agent-profiles"),
  createAgentProfile: (input: AgentProfileCreate) =>
    post<AgentProfile>("/api/agent-profiles", input),
  updateAgentProfile: (id: string, input: AgentProfileUpdate) =>
    request<AgentProfile>(`/api/agent-profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteAgentProfile: (id: string) =>
    request<void>(`/api/agent-profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** Why a queued task is held without a Run (a phase without a usable profile); null if it is not. */
  taskHold: (id: string) => request<TaskHold>(`${task(id)}/hold`),
  createProject: (input: ProjectCreate) => post<Project>("/api/projects", input),
  updateProject: (id: string, input: ProjectUpdate) =>
    request<Project>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteProject: (id: string) =>
    request<void>(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createTask: (input: TaskCreate) => post<TaskDetail>("/api/tasks", input),
  addInstruction: (id: string, input: PhaseInstructionInput) =>
    post<PhaseInstruction>(`${task(id)}/instructions`, input),
  updateInstruction: (id: string, instructionId: string, input: InstructionUpdate) =>
    request<PhaseInstruction>(`${task(id)}/instructions/${encodeURIComponent(instructionId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  removeInstruction: (id: string, instructionId: string) =>
    request<void>(`${task(id)}/instructions/${encodeURIComponent(instructionId)}`, {
      method: "DELETE",
    }),
  cancelTask: (id: string) => post<Task>(`${task(id)}/cancel`),
  pauseTask: (id: string) => post<Task>(`${task(id)}/pause`),
  resumeTask: (id: string) => post<Task>(`${task(id)}/resume`),
  addDependency: (id: string, dependsOnId: string) =>
    request<{ created: boolean }>(`${task(id)}/dependencies/${encodeURIComponent(dependsOnId)}`, {
      method: "PUT",
    }),
  removeDependency: (id: string, dependsOnId: string) =>
    request<void>(`${task(id)}/dependencies/${encodeURIComponent(dependsOnId)}`, {
      method: "DELETE",
    }),
  approveSpec: (id: string, version: number) =>
    post<SpecResponse>(`${task(id)}/specs/${version}/approve`),
  requestChanges: (id: string, version: number, comments: string) =>
    post<SpecResponse>(`${task(id)}/specs/${version}/request-changes`, { comments }),
  editAndApprove: (id: string, version: number, content: SpecContent) =>
    post<SpecResponse>(`${task(id)}/specs/${version}/edit-and-approve`, { content }),
  openQuestions: () => request<Question[]>("/api/questions?status=open"),
  answerQuestion: (id: string, answer: string) =>
    post<AnswerResponse>(`/api/questions/${encodeURIComponent(id)}/answer`, { answer }),
  blocked: () => request<BlockedAgent[]>("/api/blocked"),
  providerSettings: () => request<AgentProviderSettings>("/api/settings/providers"),
  updateProviderSettings: (input: AgentProviderPatch) =>
    request<AgentProviderSettings>("/api/settings/providers", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  concurrencySettings: () => request<ConcurrencySettings>("/api/settings/concurrency"),
  updateConcurrencySettings: (input: ConcurrencySettings) =>
    request<ConcurrencySettings>("/api/settings/concurrency", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  verificationSettings: () => request<VerificationSettings>("/api/settings/verification"),
  updateVerificationSettings: (input: VerificationSettings) =>
    request<VerificationSettings>("/api/settings/verification", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  focusBlocked: (runId: string) => post<void>(`/api/blocked/${encodeURIComponent(runId)}/focus`),
  /** Focuses a Run's agent in herdr (Pane column of the Runs tables). */
  focusRun: (runId: string) => post<void>(`/api/runs/${encodeURIComponent(runId)}/focus`),
};
