import { describe, expect, it } from "vitest";
import {
  AgentProfile,
  AgentProfileCreate,
  AgentProfileUpdate,
  MAX_PHASE_TIMEOUT_MINUTES,
  PhaseProfiles,
  PROFILE_COLORS,
  PROFILE_ICONS,
  PROJECT_COLORS,
  PROJECT_ICONS,
  ProfileModel,
  Project,
  ProjectColor,
  ProjectCreate,
  ProjectIcon,
  ProjectLimits,
  ProjectUpdate,
  projectRepository,
  unassignedPhases,
} from "./index.ts";

const validRepo = {
  slug: "lunas-queue",
  remote: "sergiowero/lunas-queue",
  baseBranch: "main",
  localPath: "/Users/sergio/workspace/lunas-queue",
};

const validCreate = { name: "lunas-queue", repositories: [validRepo] };

/** validCreate with its single repository changed. */
const withRepo = (overrides: Record<string, unknown>) => ({
  ...validCreate,
  repositories: [{ ...validRepo, ...overrides }],
});

/** A stored repository, as the DB returns it. */
const storedRepo = (overrides: Record<string, unknown> = {}) => ({
  ...validRepo,
  id: crypto.randomUUID(),
  provider: "github",
  testCommand: null,
  bootstrap: null,
  ...overrides,
});

const uuid = () => crypto.randomUUID();

describe("ProfileModel", () => {
  it("accepts effort only with the levels of claude --effort", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(ProfileModel.parse({ kind: "claude", effort }).effort).toBe(effort);
    }
    expect(ProfileModel.safeParse({ kind: "claude", effort: "turbo" }).success).toBe(false);
  });

  it("keeps the provider, model and args, with empty args by default", () => {
    expect(ProfileModel.parse({ kind: "claude" })).toEqual({ kind: "claude", args: [] });
    expect(ProfileModel.parse({ kind: "codex", model: "gpt-5", args: ["--x"] })).toEqual({
      kind: "codex",
      model: "gpt-5",
      args: ["--x"],
    });
  });

  it("accepts Claude, Copilot and Codex and rejects other providers or an empty model", () => {
    for (const kind of ["claude", "copilot", "codex"]) {
      expect(ProfileModel.safeParse({ kind }).success).toBe(true);
    }
    expect(ProfileModel.safeParse({ kind: "gemini" }).success).toBe(false);
    expect(ProfileModel.safeParse({ kind: "claude", model: "" }).success).toBe(false);
  });

  it("rejects effort together with --effort in args, naming the flag", () => {
    for (const args of [["--effort", "low"], ["--effort=low"]]) {
      const result = ProfileModel.safeParse({ kind: "claude", effort: "high", args });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toContain("--effort");
    }
    // Without effort the flag in args is still allowed (existing behavior).
    expect(ProfileModel.safeParse({ kind: "claude", args: ["--effort", "low"] }).success).toBe(
      true,
    );
  });
});

describe("AgentProfileCreate", () => {
  const model = { kind: "claude" as const, model: "opus" };

  it("accepts a name and from 1 to 10 models, keeping their order", () => {
    const models = [model, { kind: "codex" as const, model: "gpt-5" }];
    const parsed = AgentProfileCreate.parse({ name: "Fast", models });
    expect(parsed.models.map((m) => m.kind)).toEqual(["claude", "codex"]);
    expect(
      AgentProfileCreate.safeParse({ name: "Max", models: Array.from({ length: 10 }, () => model) })
        .success,
    ).toBe(true);
  });

  it.each([
    ["no models", { name: "Fast", models: [] }],
    [
      "more than 10 models",
      { name: "Fast", models: Array.from({ length: 11 }, () => ({ kind: "claude" })) },
    ],
    ["an empty name", { name: "  ", models: [{ kind: "claude" }] }],
    ["unknown fields", { name: "Fast", models: [{ kind: "claude" }], id: uuid() }],
    [
      "a model with a conflicting effort flag",
      {
        name: "Fast",
        models: [{ kind: "claude", effort: "high", args: ["--effort", "low"] }],
      },
    ],
  ])("rejects %s", (_label, input) => {
    expect(AgentProfileCreate.safeParse(input).success).toBe(false);
  });

  it("the PATCH is partial", () => {
    expect(AgentProfileUpdate.parse({ name: "Slow" })).toEqual({ name: "Slow" });
    expect(AgentProfileUpdate.safeParse({ models: [] }).success).toBe(false);
  });
});

describe("profile appearance", () => {
  const models = [{ kind: "claude" as const }];

  it("accepts every icon and color of the closed sets on create and update", () => {
    for (const icon of PROFILE_ICONS) {
      expect(AgentProfileCreate.safeParse({ name: "A", models, icon }).success).toBe(true);
    }
    for (const color of PROFILE_COLORS) {
      expect(AgentProfileUpdate.safeParse({ color }).success).toBe(true);
    }
  });

  it("leaves icon and color optional on create and update", () => {
    expect(AgentProfileCreate.parse({ name: "A", models })).not.toHaveProperty("icon");
    expect(AgentProfileUpdate.parse({ name: "B" })).toEqual({ name: "B" });
  });

  it.each([
    [
      "create icon",
      () => AgentProfileCreate.safeParse({ name: "A", models, icon: "star" }),
      "icon",
    ],
    [
      "create color",
      () => AgentProfileCreate.safeParse({ name: "A", models, color: "beige" }),
      "color",
    ],
    ["update icon", () => AgentProfileUpdate.safeParse({ icon: "" }), "icon"],
    ["update color", () => AgentProfileUpdate.safeParse({ color: "#ff0000" }), "color"],
  ])("rejects a value outside the set: %s", (_label, parse, path) => {
    const result = parse();
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([path]);
  });

  it("a stored profile requires both icon and color", () => {
    const base = {
      id: uuid(),
      name: "A",
      models,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    expect(AgentProfile.safeParse(base).success).toBe(false);
    expect(
      AgentProfile.safeParse({ ...base, icon: PROFILE_ICONS[0], color: PROFILE_COLORS[0] }).success,
    ).toBe(true);
  });
});

describe("PhaseProfiles", () => {
  it("leaves every phase unassigned by default", () => {
    expect(PhaseProfiles.parse({})).toEqual({
      refine: null,
      implement: null,
      verify: null,
      deliver: null,
    });
  });

  it("accepts profile ids or null and rejects anything else", () => {
    const id = uuid();
    expect(PhaseProfiles.parse({ implement: id }).implement).toBe(id);
    expect(PhaseProfiles.safeParse({ implement: "claude" }).success).toBe(false);
    expect(PhaseProfiles.safeParse({ review: id }).success).toBe(false);
  });

  it("lists the unassigned phases", () => {
    const id = uuid();
    expect(unassignedPhases(PhaseProfiles.parse({ implement: id, verify: id }))).toEqual([
      "refine",
      "deliver",
    ]);
    expect(
      unassignedPhases(PhaseProfiles.parse({ refine: id, implement: id, verify: id, deliver: id })),
    ).toEqual([]);
  });
});

describe("ProjectLimits", () => {
  it("accepts empty limits", () => {
    expect(ProjectLimits.parse({})).toEqual({});
  });

  it("accepts concurrency, per-phase timeout and iteration cap", () => {
    const limits = {
      concurrency: 2,
      phaseTimeoutMinutes: { implement: 60 },
      maxVerificationIterations: 5,
    };
    expect(ProjectLimits.parse(limits)).toEqual(limits);
  });

  it.each([
    { concurrency: 0 },
    { concurrency: 1.5 },
    { phaseTimeoutMinutes: { verify: 0 } },
    { phaseTimeoutMinutes: { review: 10 } },
    { global: 5 },
    { maxVerificationIterations: 0 },
    { maxVerificationIterations: 21 },
  ])("rejects %j", (limits) => {
    expect(ProjectLimits.safeParse(limits).success).toBe(false);
  });
});

describe("ProjectCreate", () => {
  it("applies defaults for profiles, limits and the provider", () => {
    const project = ProjectCreate.parse(validCreate);
    expect(project.agentProfiles).toEqual({
      refine: null,
      implement: null,
      verify: null,
      deliver: null,
    });
    expect(project.limits).toEqual({});
    expect(project.repositories[0]?.provider).toBe("github");
    expect(project.repositories[0]?.testCommand).toBeUndefined();
  });

  it("accepts test command and bootstrap per repository", () => {
    const project = ProjectCreate.parse(
      withRepo({ testCommand: "pnpm test", bootstrap: "pnpm install" }),
    );
    expect(project.repositories[0]).toMatchObject({
      testCommand: "pnpm test",
      bootstrap: "pnpm install",
    });
  });

  it("accepts several repositories in order", () => {
    const project = ProjectCreate.parse({
      ...validCreate,
      repositories: [
        validRepo,
        { ...validRepo, slug: "billing", remote: "acme/billing", localPath: "/r/billing" },
      ],
    });
    expect(project.repositories.map((r) => r.slug)).toEqual(["lunas-queue", "billing"]);
  });

  it.each([
    ["remote sin owner", withRepo({ remote: "lunas-queue" })],
    ["remote con url", withRepo({ remote: "https://github.com/sergiowero/lunas-queue" })],
    ["relative path", withRepo({ localPath: "workspace/lunas-queue" })],
    ["empty branch", withRepo({ baseBranch: "" })],
    ["empty test command", withRepo({ testCommand: "" })],
    ["a slug with uppercase", withRepo({ slug: "Billing" })],
    ["a slug with a slash", withRepo({ slug: "a/b" })],
    ["an unknown provider", withRepo({ provider: "gitlab" })],
    ["empty name", { ...validCreate, name: " " }],
    ["no repositories", { ...validCreate, repositories: [] }],
    [
      "a phase profile that is not an id",
      { ...validCreate, agentProfiles: { verify: { kind: "claude" } } },
    ],
  ])("rejects %s", (_label, input) => {
    expect(ProjectCreate.safeParse(input).success).toBe(false);
  });

  it.each([
    ["slug", { slug: "lunas-queue", localPath: "/r/other" }],
    ["localPath", { slug: "other", localPath: "/Users/sergio/workspace/lunas-queue" }],
  ])("rejects a duplicated %s", (field, second) => {
    const result = ProjectCreate.safeParse({
      ...validCreate,
      repositories: [validRepo, { ...validRepo, ...second }],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["repositories", 1, field]);
  });

  it("rejects unknown fields", () => {
    expect(ProjectCreate.safeParse({ ...validCreate, id: "x" }).success).toBe(false);
    expect(ProjectCreate.safeParse({ ...validCreate, repo: "a/b" }).success).toBe(false);
  });
});

describe("ProjectUpdate", () => {
  it("is partial and applies no defaults", () => {
    expect(ProjectUpdate.parse({ name: "other" })).toEqual({ name: "other" });
  });

  it("replaces the repositories, keeping the ids of the ones it updates", () => {
    const id = uuid();
    const patch = ProjectUpdate.parse({
      repositories: [{ ...validRepo, id, testCommand: null, bootstrap: null }],
    });
    expect(patch.repositories?.[0]).toMatchObject({ id, testCommand: null, bootstrap: null });
  });

  it("validates the phase profiles", () => {
    const result = ProjectUpdate.safeParse({ agentProfiles: { verify: { kind: "claude" } } });
    expect(result.success).toBe(false);
  });
});

describe("Project", () => {
  it("includes id, timestamps and its repositories", () => {
    const now = new Date();
    const project = Project.parse({
      ...ProjectCreate.parse(validCreate),
      id: crypto.randomUUID(),
      repositories: [storedRepo()],
      icon: null,
      color: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(project.createdAt).toBe(now);
    expect(projectRepository(project, "lunas-queue")?.remote).toBe("sergiowero/lunas-queue");
    expect(projectRepository(project, "missing")).toBeUndefined();
  });
});

describe("normalization and format", () => {
  it.each(["/r/a/", "/r/./a", "//r//a", "/r/b/../a"])("normaliza %s a /r/a", (localPath) => {
    expect(ProjectCreate.parse(withRepo({ localPath })).repositories[0]?.localPath).toBe("/r/a");
  });

  it.each(["/", "/..", "/./"])("rejects the root (%s)", (localPath) => {
    expect(ProjectCreate.safeParse(withRepo({ localPath })).success).toBe(false);
  });

  it("accepts owners with an underscore", () => {
    expect(ProjectCreate.safeParse(withRepo({ remote: "user_corp/repo.js" })).success).toBe(true);
  });

  it.each(["-x/y", "x/..", "x/.", "_x/y"])("rejects the remote %s", (remote) => {
    expect(ProjectCreate.safeParse(withRepo({ remote })).success).toBe(false);
  });

  it("limits the phase timeout to one week", () => {
    const at = (minutes: number) =>
      ProjectLimits.safeParse({ phaseTimeoutMinutes: { implement: minutes } }).success;
    expect(at(MAX_PHASE_TIMEOUT_MINUTES)).toBe(true);
    expect(at(MAX_PHASE_TIMEOUT_MINUTES + 1)).toBe(false);
  });

  it("the PATCH of agentProfiles is partial per phase, without defaults, and null unassigns", () => {
    const id = uuid();
    const patch = ProjectUpdate.parse({ agentProfiles: { verify: id, deliver: null } });
    expect(patch.agentProfiles).toEqual({ verify: id, deliver: null });
  });
});

describe("project icon and color", () => {
  it("the icon set and the color palette are closed", () => {
    expect(PROJECT_ICONS).toEqual([
      "folder",
      "code",
      "terminal",
      "globe",
      "database",
      "server",
      "rocket",
      "book",
      "package",
      "mobile",
      "cloud",
      "bolt",
      "pokeball",
    ]);
    expect(PROJECT_COLORS).toEqual([
      "red",
      "orange",
      "amber",
      "green",
      "teal",
      "blue",
      "violet",
      "pink",
    ]);
    expect(ProjectIcon.safeParse("rocket").success).toBe(true);
    expect(ProjectIcon.safeParse("pokeball").success).toBe(true);
    expect(ProjectColor.safeParse("teal").success).toBe(true);
  });

  it("a creation request keeps the icon and the color it brings", () => {
    const project = ProjectCreate.parse({ ...validCreate, icon: "rocket", color: "teal" });
    expect(project).toMatchObject({ icon: "rocket", color: "teal" });
  });

  it("a creation request without icon or color leaves them out", () => {
    const project = ProjectCreate.parse(validCreate);
    expect(project.icon).toBeUndefined();
    expect(project.color).toBeUndefined();
  });

  it("icon and color are independent: each can be set without the other", () => {
    expect(ProjectCreate.parse({ ...validCreate, icon: "book" }).color).toBeUndefined();
    expect(ProjectCreate.parse({ ...validCreate, color: "blue" }).icon).toBeUndefined();
  });

  it.each([
    ["icon", { icon: "unicorn" }],
    ["color", { color: "#ff0000" }],
  ])("rejects a creation request with a %s outside its set, at that path", (path, overrides) => {
    const result = ProjectCreate.safeParse({ ...validCreate, ...overrides });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path[0])).toContain(path);
  });

  it.each([
    ["icon", { icon: "unicorn" }],
    ["color", { color: "#ff0000" }],
  ])("rejects an update with a %s outside its set, at that path", (path, patch) => {
    const result = ProjectUpdate.safeParse(patch);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path[0])).toContain(path);
  });

  it("an update with color null clears it and leaves the icon out", () => {
    expect(ProjectUpdate.parse({ color: null })).toEqual({ color: null });
  });

  it("an update with only an icon leaves the color out", () => {
    expect(ProjectUpdate.parse({ icon: "database" })).toEqual({ icon: "database" });
  });

  it("a stored project has a nullable icon and color, never undefined", () => {
    const now = new Date();
    const base = {
      ...ProjectCreate.parse(validCreate),
      id: crypto.randomUUID(),
      repositories: [storedRepo()],
      createdAt: now,
      updatedAt: now,
    };
    expect(Project.parse({ ...base, icon: null, color: null })).toMatchObject({
      icon: null,
      color: null,
    });
    expect(Project.safeParse(base).success).toBe(false);
    expect(Project.safeParse({ ...base, icon: "unicorn", color: null }).success).toBe(false);
  });
});
