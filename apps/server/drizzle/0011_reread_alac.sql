-- ALAC songs were stored with the bit depth of the general audio header, often a
-- wrong 16. Forgetting their file time makes the next scan read them again, and
-- forgetting the last scan makes that scan due now.
UPDATE `libraries` SET `last_scan_at` = NULL WHERE `id` IN (SELECT `library_id` FROM `tracks` WHERE `codec` = 'ALAC');
--> statement-breakpoint
UPDATE `media_files` SET `mtime_ms` = -1 WHERE `id` IN (SELECT `media_file_id` FROM `tracks` WHERE `codec` = 'ALAC');
