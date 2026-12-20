CREATE TABLE `halo_addons` (
	`user_id` integer NOT NULL,
	`transport_url` text NOT NULL,
	`id` text NOT NULL,
	`manifest` text NOT NULL,
	`position` integer NOT NULL,
	`hide_catalogs` integer DEFAULT false NOT NULL,
	`added_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `halo_addons_user_url` ON `halo_addons` (`user_id`,`transport_url`);--> statement-breakpoint
CREATE UNIQUE INDEX `halo_addons_id` ON `halo_addons` (`id`);--> statement-breakpoint
CREATE TABLE `halo_library` (
	`user_id` integer NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`poster` text,
	`added_at` integer NOT NULL,
	`removed_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `halo_library_pk` ON `halo_library` (`user_id`,`id`);--> statement-breakpoint
CREATE TABLE `halo_settings` (
	`user_id` integer PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `halo_watch_states` (
	`user_id` integer NOT NULL,
	`video_id` text NOT NULL,
	`item_id` text NOT NULL,
	`position_sec` real NOT NULL,
	`duration_sec` real NOT NULL,
	`watched` integer NOT NULL,
	`name` text,
	`poster` text,
	`removed_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `halo_watch_states_pk` ON `halo_watch_states` (`user_id`,`video_id`);--> statement-breakpoint
CREATE INDEX `halo_watch_states_item` ON `halo_watch_states` (`user_id`,`item_id`);