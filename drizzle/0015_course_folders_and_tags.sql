CREATE TABLE `folders` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_folders_owner_name` ON `folders` (`owner`,`name`);
--> statement-breakpoint
ALTER TABLE `classrooms` ADD COLUMN `folder_id` text REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE set null;
--> statement-breakpoint
ALTER TABLE `classrooms` ADD COLUMN `tags` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
CREATE INDEX `idx_classrooms_owner_folder_created` ON `classrooms` (`owner`,`folder_id`,`created_at`);
