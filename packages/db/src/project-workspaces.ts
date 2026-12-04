// herdr workspace of each repository of a project (ADR uw-16-dispatcher,
// docs/decisions/multi-repo-projects.md). It is not project configuration: the dispatcher writes it
// when ensuring the workspace and it only serves as a hint to find it again.
import type { ProjectWorkspaceStore } from "@lunasq/domain";
import { eq } from "drizzle-orm";
import type { LunasqDatabase } from "./client.ts";
import { projectRepositories } from "./schema.ts";

export class ProjectWorkspaceRepository implements ProjectWorkspaceStore {
  private readonly db: LunasqDatabase;

  constructor(db: LunasqDatabase) {
    this.db = db;
  }

  get(repositoryId: string): string | null {
    return (
      this.db
        .select({ id: projectRepositories.herdrWorkspaceId })
        .from(projectRepositories)
        .where(eq(projectRepositories.id, repositoryId))
        .get()?.id ?? null
    );
  }

  record(repositoryId: string, workspaceId: string): void {
    this.db
      .update(projectRepositories)
      .set({ herdrWorkspaceId: workspaceId })
      .where(eq(projectRepositories.id, repositoryId))
      .run();
  }
}
