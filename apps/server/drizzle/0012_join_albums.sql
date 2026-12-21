DROP INDEX `albums_key`;--> statement-breakpoint
ALTER TABLE `albums` ADD `group_key` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `albums_key` ON `albums` (`library_id`,`artist_id`,`name_key`,`group_key`);--> statement-breakpoint
ALTER TABLE `tracks` ADD `album_artist_guessed` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Whether a file names its album artist was not kept. Forgetting the file times makes
-- the next scan read the tags again, and forgetting the last scan makes it due now.
UPDATE `libraries` SET `last_scan_at` = NULL WHERE `kind` = 'music';
--> statement-breakpoint
UPDATE `media_files` SET `mtime_ms` = -1 WHERE `id` IN (SELECT `media_file_id` FROM `tracks`);
