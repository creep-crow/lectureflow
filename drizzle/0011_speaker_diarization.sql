ALTER TABLE `classrooms` ADD `speaker_labels` text DEFAULT '{}' NOT NULL;
--> statement-breakpoint
ALTER TABLE `segments` ADD `speaker` text;
