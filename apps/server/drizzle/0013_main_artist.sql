ALTER TABLE `tracks` ADD `artist_credit` text;--> statement-breakpoint
-- Songs were filed under everyone they credit. Reading the tags again files them
-- under the main artist; see 0012_join_albums.sql.
UPDATE `libraries` SET `last_scan_at` = NULL WHERE `kind` = 'music';
--> statement-breakpoint
UPDATE `media_files` SET `mtime_ms` = -1 WHERE `id` IN (SELECT `media_file_id` FROM `tracks`);
