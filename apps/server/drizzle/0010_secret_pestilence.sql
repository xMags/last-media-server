CREATE TABLE `lmp_likes` (
	`user_id` integer NOT NULL,
	`track_id` text NOT NULL,
	`liked_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `track_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `lmp_playlist_tracks` (
	`playlist_id` integer NOT NULL,
	`track_id` text NOT NULL,
	`position` integer NOT NULL,
	PRIMARY KEY(`playlist_id`, `track_id`),
	FOREIGN KEY (`playlist_id`) REFERENCES `lmp_playlists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `lmp_playlist_tracks_order` ON `lmp_playlist_tracks` (`playlist_id`,`position`);--> statement-breakpoint
CREATE TABLE `lmp_playlists` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`source_url` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lmp_playlists_public_id_unique` ON `lmp_playlists` (`public_id`);--> statement-breakpoint
CREATE INDEX `lmp_playlists_user` ON `lmp_playlists` (`user_id`);--> statement-breakpoint
CREATE TABLE `lmp_plays` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`event_id` text NOT NULL,
	`track_id` text NOT NULL,
	`played_at` integer NOT NULL,
	`position_sec` real NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lmp_plays_event` ON `lmp_plays` (`user_id`,`event_id`);--> statement-breakpoint
CREATE INDEX `lmp_plays_recent` ON `lmp_plays` (`user_id`,`played_at`);--> statement-breakpoint
CREATE TABLE `lmp_preferences` (
	`user_id` integer PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
