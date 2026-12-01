CREATE TABLE `device_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`label` text NOT NULL,
	`token_hash` text NOT NULL,
	`prev_token_hash` text,
	`prev_token_retired` integer DEFAULT false NOT NULL,
	`session_hash` text NOT NULL,
	`session_expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`max_expires_at` text,
	`revoked_at` text,
	`revoked_reason` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_sessions_token_hash_unique` ON `device_sessions` (`token_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_sessions_session_hash_unique` ON `device_sessions` (`session_hash`);--> statement-breakpoint
CREATE INDEX `device_sessions_user` ON `device_sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `device_sessions_prev` ON `device_sessions` (`prev_token_hash`);