CREATE TABLE `episodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title_id` integer NOT NULL,
	`season` integer NOT NULL,
	`episode` integer NOT NULL,
	`name` text,
	`overview` text,
	`thumbnail` text,
	`released` text,
	FOREIGN KEY (`title_id`) REFERENCES `titles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `episodes_unique` ON `episodes` (`title_id`,`season`,`episode`);--> statement-breakpoint
CREATE TABLE `libraries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_scan_at` integer,
	`last_scan_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `libraries_public_id_unique` ON `libraries` (`public_id`);--> statement-breakpoint
CREATE TABLE `library_folders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`library_id` integer NOT NULL,
	`path` text NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `library_folders_unique` ON `library_folders` (`library_id`,`path`);--> statement-breakpoint
CREATE TABLE `media_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`library_id` integer NOT NULL,
	`path` text NOT NULL,
	`size` integer NOT NULL,
	`mtime_ms` integer NOT NULL,
	`title_id` integer,
	`season` integer,
	`episode` integer,
	`episode_end` integer,
	`status` text NOT NULL,
	`problem` text,
	`manual` integer DEFAULT false NOT NULL,
	`probe` text,
	`added_at` integer NOT NULL,
	`seen_at` integer NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`title_id`) REFERENCES `titles`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_files_public_id_unique` ON `media_files` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `media_files_path` ON `media_files` (`path`);--> statement-breakpoint
CREATE INDEX `media_files_title` ON `media_files` (`title_id`);--> statement-breakpoint
CREATE INDEX `media_files_library` ON `media_files` (`library_id`,`status`);--> statement-breakpoint
CREATE TABLE `subtitles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`media_file_id` integer NOT NULL,
	`path` text NOT NULL,
	`lang` text NOT NULL,
	`format` text NOT NULL,
	`forced` integer DEFAULT false NOT NULL,
	`seen_at` integer NOT NULL,
	FOREIGN KEY (`media_file_id`) REFERENCES `media_files`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subtitles_public_id_unique` ON `subtitles` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `subtitles_path` ON `subtitles` (`path`);--> statement-breakpoint
CREATE INDEX `subtitles_file` ON `subtitles` (`media_file_id`);--> statement-breakpoint
CREATE TABLE `titles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`library_id` integer NOT NULL,
	`type` text NOT NULL,
	`match_key` text NOT NULL,
	`name` text NOT NULL,
	`year` integer,
	`imdb_id` text,
	`overview` text,
	`poster` text,
	`background` text,
	`genres` text,
	`release_info` text,
	`added_at` integer NOT NULL,
	`meta_checked_at` integer,
	`manual` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `titles_public_id_unique` ON `titles` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `titles_match` ON `titles` (`library_id`,`type`,`match_key`);--> statement-breakpoint
CREATE INDEX `titles_imdb` ON `titles` (`imdb_id`);--> statement-breakpoint
CREATE TABLE `user_libraries` (
	`user_id` integer NOT NULL,
	`library_id` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_libraries_pk` ON `user_libraries` (`user_id`,`library_id`);