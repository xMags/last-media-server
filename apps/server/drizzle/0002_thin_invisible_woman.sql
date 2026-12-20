CREATE TABLE `albums` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`library_id` integer NOT NULL,
	`artist_id` integer NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`year` integer,
	`genre` text,
	`cover_path` text,
	`cover_track_id` integer,
	`added_at` integer NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artist_id`) REFERENCES `artists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `albums_public_id_unique` ON `albums` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `albums_key` ON `albums` (`library_id`,`artist_id`,`name_key`);--> statement-breakpoint
CREATE INDEX `albums_artist` ON `albums` (`artist_id`);--> statement-breakpoint
CREATE TABLE `artists` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`library_id` integer NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artists_public_id_unique` ON `artists` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `artists_key` ON `artists` (`library_id`,`name_key`);--> statement-breakpoint
CREATE TABLE `tracks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`media_file_id` integer NOT NULL,
	`library_id` integer NOT NULL,
	`album_id` integer NOT NULL,
	`artist_id` integer NOT NULL,
	`title` text NOT NULL,
	`track_no` integer,
	`disc_no` integer,
	`duration_ms` integer,
	`year` integer,
	`genre` text,
	`codec` text,
	`bitrate` integer,
	`sample_rate` integer,
	`bit_depth` integer,
	`has_picture` integer DEFAULT false NOT NULL,
	`lyrics` text,
	`lyrics_path` text,
	FOREIGN KEY (`media_file_id`) REFERENCES `media_files`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`album_id`) REFERENCES `albums`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artist_id`) REFERENCES `artists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tracks_media_file_id_unique` ON `tracks` (`media_file_id`);--> statement-breakpoint
CREATE INDEX `tracks_album` ON `tracks` (`album_id`);--> statement-breakpoint
CREATE INDEX `tracks_artist` ON `tracks` (`artist_id`);--> statement-breakpoint
CREATE INDEX `tracks_library` ON `tracks` (`library_id`);--> statement-breakpoint
ALTER TABLE `access_keys` ADD `secret_enc` text;