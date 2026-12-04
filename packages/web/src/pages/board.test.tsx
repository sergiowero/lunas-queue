import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FakeApi, projectRepository, taskRepository } from "../../test/fake-api.ts";
import { renderApp } from "../../test/render.tsx";

describe("per-project board", () => {
  it("groups the project's tasks into columns by state", async () => {
    const fake = new FakeApi();
    const project = fake.addProject({ name: "lunas-queue" });
    const other = fake.addProject();
    fake.addTask(project.id, { goal: "Por refinar" });
    fake.addTask(project.id, {
      goal: "Implementando",
      state: "in_progress",
      subState: "running",
    });
    fake.addTask(project.id, {
      goal: "Entregada",
      state: "completed",
      subState: null,
      prState: "merged",
      repositories: [taskRepository({ prUrl: "https://github.com/o/r/pull/7", prState: "merged" })],
    });
    fake.addTask(other.id, { goal: "Ajena" });
    renderApp(`/projects/${project.id}`, fake);

    expect(await screen.findByRole("heading", { name: "lunas-queue" })).toBeTruthy();
    const column = (name: string) => within(screen.getByRole("region", { name }));
    expect(column("Draft").getByRole("link", { name: "Por refinar" })).toBeTruthy();
    expect(column("In progress").getByText("corriendo")).toBeTruthy();
    expect(column("Completed").getByRole("link", { name: "PR merged" })).toHaveProperty(
      "href",
      "https://github.com/o/r/pull/7",
    );
    expect(column("Refined").getByText("Sin tareas")).toBeTruthy();
    expect(screen.queryByText("Ajena")).toBeNull();
  });

  it("a paused task appears in the Paused column with its label", async () => {
    const fake = new FakeApi();
    const project = fake.addProject({ name: "lunas-queue" });
    fake.addTask(project.id, { goal: "En pausa", state: "paused", subState: null });
    renderApp(`/projects/${project.id}`, fake);

    const column = within(await screen.findByRole("region", { name: "Paused" }));
    expect(column.getByRole("link", { name: "En pausa" })).toBeTruthy();
  });

  it("shows the task's title and, while there is none, its goal", async () => {
    const fake = new FakeApi();
    const project = fake.addProject({ name: "lunas-queue" });
    fake.addTask(project.id, { goal: "Goal largo de la primera", title: "Título corto" });
    fake.addTask(project.id, { goal: "Sin refinar todavía" });
    renderApp(`/projects/${project.id}`, fake);

    expect(await screen.findByRole("link", { name: "Título corto" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sin refinar todavía" })).toBeTruthy();
    expect(screen.queryByText("Goal largo de la primera")).toBeNull();
  });

  it("links to task creation with the chosen project", async () => {
    const fake = new FakeApi();
    const project = fake.addProject({ name: "lunas-queue" });
    const { user, router } = renderApp(`/projects/${project.id}`, fake);
    await user.click(await screen.findByRole("link", { name: "Nueva tarea en este proyecto" }));
    expect(router.state.location.pathname).toBe("/tasks/new");
    expect(router.state.location.search).toEqual({ projectId: project.id });
  });

  it("lists the projects at /projects", async () => {
    const fake = new FakeApi();
    const project = fake.addProject({
      name: "lunas-queue",
      repositories: [projectRepository({ remote: "sergiowero/lunas-queue" })],
    });
    renderApp("/projects", fake);
    expect(await screen.findByRole("link", { name: "lunas-queue" })).toHaveProperty(
      "href",
      expect.stringContaining(`/projects/${project.id}`),
    );
    expect(screen.getByText("sergiowero/lunas-queue")).toBeTruthy();
  });

  it("a task with several PRs shows one link per repository, named after it", async () => {
    const fake = new FakeApi();
    const project = fake.addProject({ name: "multi" });
    fake.addTask(project.id, {
      goal: "Dos PRs",
      state: "completed",
      subState: null,
      prState: "open",
      repositories: [
        taskRepository({
          slug: "api",
          prUrl: "https://github.com/acme/api/pull/1",
          prState: "merged",
        }),
        taskRepository({
          slug: "web",
          prUrl: "https://github.com/acme/web/pull/2",
          prState: "open",
        }),
      ],
    });
    renderApp(`/projects/${project.id}`, fake);

    const column = within(await screen.findByRole("region", { name: "Completed" }));
    expect(column.getByRole("link", { name: "api: PR merged" }).getAttribute("href")).toBe(
      "https://github.com/acme/api/pull/1",
    );
    expect(column.getByRole("link", { name: "web: PR open" }).getAttribute("href")).toBe(
      "https://github.com/acme/web/pull/2",
    );
  });
});
