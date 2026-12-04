-- Multi-repo projects (docs/decisions/multi-repo-projects.md): the repository columns of `projects` move to
-- `project_repositories` and the worktree and PR of each task move to `task_repositories`. Every existing project
-- becomes a project with one repository whose id is the project's id and whose slug is the repo name; every task
-- with a worktree or a PR keeps them in that repository. `tasks.branch` and `tasks.pr_state` (now the aggregate of
-- its PRs) stay. Re-running the inserts leaves the same rows.
CREATE TABLE `project_repositories` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`slug` text NOT NULL,
	`provider` text DEFAULT 'github' NOT NULL,
	`remote` text NOT NULL,
	`base_branch` text NOT NULL,
	`local_path` text NOT NULL,
	`test_command` text,
	`bootstrap` text,
	`position` integer NOT NULL,
	`herdr_workspace_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_repositories_provider_enum" CHECK("project_repositories"."provider" in ('github'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_repositories_local_path_unique` ON `project_repositories` (`local_path`);--> statement-breakpoint
CREATE UNIQUE INDEX `project_repositories_slug_unique` ON `project_repositories` (`project_id`,`slug`);--> statement-breakpoint
CREATE INDEX `project_repositories_project_idx` ON `project_repositories` (`project_id`,`position`);--> statement-breakpoint
CREATE TABLE `task_repositories` (
	`task_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`worktree_path` text,
	`pr_url` text,
	`pr_state` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`task_id`, `repository_id`),
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `project_repositories`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "task_repositories_pr_state_enum" CHECK("task_repositories"."pr_state" in ('open', 'merged', 'closed'))
);
--> statement-breakpoint
CREATE INDEX `task_repositories_repository_idx` ON `task_repositories` (`repository_id`);--> statement-breakpoint
INSERT OR IGNORE INTO `project_repositories` (`id`, `project_id`, `slug`, `provider`, `remote`, `base_branch`, `local_path`, `test_command`, `bootstrap`, `position`, `herdr_workspace_id`)
SELECT `id`, `id`,
	CASE WHEN lower(substr(`repo`, instr(`repo`, '/') + 1, 1)) GLOB '[a-z0-9]'
		THEN substr(lower(substr(`repo`, instr(`repo`, '/') + 1)), 1, 64)
		ELSE substr('r' || lower(substr(`repo`, instr(`repo`, '/') + 1)), 1, 64) END,
	'github', `repo`, `base_branch`, `local_path`, `test_command`, `bootstrap`, 0, `herdr_workspace_id`
FROM `projects`;
--> statement-breakpoint
INSERT OR IGNORE INTO `task_repositories` (`task_id`, `repository_id`, `worktree_path`, `pr_url`, `pr_state`)
SELECT `id`, `project_id`, `worktree_path`, `pr_url`, CASE WHEN `pr_url` IS NULL THEN NULL ELSE `pr_state` END
FROM `tasks` WHERE `worktree_path` IS NOT NULL OR `pr_url` IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `specs` ADD `repositories` text;--> statement-breakpoint
DROP INDEX `projects_local_path_unique`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `repo`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `base_branch`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `local_path`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `test_command`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `bootstrap`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `herdr_workspace_id`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `worktree_path`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `pr_url`;