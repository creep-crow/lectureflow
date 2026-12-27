CREATE TABLE IF NOT EXISTS `chat_messages` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`classroom_id` text NOT NULL,
	`owner` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`model` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`classroom_id`) REFERENCES `classrooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `chat_messages_id_unique` ON `chat_messages` (`id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_chat_messages_classroom_seq` ON `chat_messages` (`classroom_id`,`seq`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_chat_messages_owner_classroom_seq` ON `chat_messages` (`owner`,`classroom_id`,`seq`);
