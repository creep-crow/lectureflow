CREATE TABLE `provider_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`classroom_id` text,
	`owner` text NOT NULL,
	`endpoint` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`prompt_tokens` integer,
	`completion_tokens` integer,
	`total_tokens` integer,
	`reasoning_tokens` integer,
	`audio_tokens` integer,
	`latency_ms` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`classroom_id`) REFERENCES `classrooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_provider_usage_classroom_created` ON `provider_usage` (`classroom_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_provider_usage_owner_created` ON `provider_usage` (`owner`,`created_at`);