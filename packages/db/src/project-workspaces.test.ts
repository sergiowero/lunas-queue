import { describe, expect, it } from "vitest";
import { ProjectWorkspaceRepository } from "./project-workspaces.ts";
import { ProjectRepository } from "./projects.ts";
import { insertProject, insertRepository, migratedDatabase } from "./test-helpers.ts";

describe("ProjectWorkspaceRepository", () => {
  it("stores each repository's herdr workspace without touching the configuration", () => {
    const db = migratedDatabase();
    const project = insertProject(db);
    const second = insertRepository(db, project.id);
    const repo = new ProjectWorkspaceRepository(db);
    expect(repo.get(project.repositoryId)).toBeNull();

    repo.record(project.repositoryId, "w3");
    repo.record(second.id, "w4");

    expect(repo.get(project.repositoryId)).toBe("w3");
    expect(repo.get(second.id)).toBe("w4");
    const stored = new ProjectRepository(db).get(project.id);
    expect(stored?.repositories[0]).not.toHaveProperty("herdrWorkspaceId");
    expect(repo.get("no-existe")).toBeNull();
  });
});
