DROP TABLE `user_identities`;--> statement-breakpoint
DELETE FROM `settings` WHERE `key` IN ('ssoEnabled', 'ssoIssuer', 'ssoClientId', 'ssoClientSecret', 'ssoLabel', 'haloClientId');