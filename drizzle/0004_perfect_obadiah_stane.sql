CREATE INDEX `idx_analyses_owner_classroom_created` ON `analyses` (`owner`,`classroom_id`,"created_at" desc);--> statement-breakpoint
CREATE INDEX `idx_classrooms_owner_active_created` ON `classrooms` (`owner`,"created_at" desc,"id" desc) WHERE "classrooms"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_classrooms_owner_trash_deleted` ON `classrooms` (`owner`,"deleted_at" desc,"id" desc) WHERE "classrooms"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_segments_owner_classroom_seq` ON `segments` (`owner`,`classroom_id`,`seq`);