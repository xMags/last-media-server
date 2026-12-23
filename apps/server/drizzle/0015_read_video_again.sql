-- Films and episodes were stored without their Dolby Vision, Atmos and speaker
-- details. A scan reads files saved without them again; forgetting the last one
-- makes that scan due now.
UPDATE `libraries` SET `last_scan_at` = NULL WHERE `kind` <> 'music';
