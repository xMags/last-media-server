CREATE TABLE `linked_services` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`token_enc` text,
	`manifest` text,
	`enabled` integer DEFAULT true NOT NULL,
	`last_check_at` integer,
	`last_error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `linked_services_public_id_unique` ON `linked_services` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `linked_services_kind_url` ON `linked_services` (`kind`,`url`);