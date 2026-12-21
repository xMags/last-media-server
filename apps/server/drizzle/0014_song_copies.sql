ALTER TABLE `tracks` ADD `copy_of` text;--> statement-breakpoint
-- Copies are found at the end of a scan; forgetting the last one makes it due now.
UPDATE `libraries` SET `last_scan_at` = NULL WHERE `kind` = 'music';
