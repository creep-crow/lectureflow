import { desc, sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  index,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/sqlite-core";
export const folders = sqliteTable(
  "folders",
  {
    id: text("id").primaryKey(),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("idx_folders_owner_name").on(t.owner, t.name)],
);
export const classrooms = sqliteTable(
  "classrooms",
  {
    id: text("id").primaryKey(),
    owner: text("owner").notNull(),
    title: text("title").notNull(),
    createdAt: text("created_at").notNull(),
    notes: text("notes").notNull().default(""),
    speakerLabels: text("speaker_labels").notNull().default("{}"),
    speakerLabelsRevision: integer("speaker_labels_revision")
      .notNull()
      .default(0),
    folderId: text("folder_id").references(() => folders.id, {
      onDelete: "set null",
    }),
    tags: text("tags").notNull().default("[]"),
    revision: integer("revision").notNull().default(0),
    segmentsRevision: integer("segments_revision").notNull().default(0),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("idx_classrooms_owner_created").on(t.owner, t.createdAt),
    index("idx_classrooms_owner_folder_created").on(
      t.owner,
      t.folderId,
      t.createdAt,
    ),
    index("idx_classrooms_owner_active_folder_created")
      .on(t.owner, t.folderId, desc(t.createdAt), desc(t.id))
      .where(sql`${t.deletedAt} IS NULL`),
    index("idx_classrooms_owner_active_created")
      .on(t.owner, desc(t.createdAt), desc(t.id))
      .where(sql`${t.deletedAt} IS NULL`),
    index("idx_classrooms_owner_trash_deleted")
      .on(t.owner, desc(t.deletedAt), desc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
  ],
);
export const classroomTags = sqliteTable(
  "classroom_tags",
  {
    owner: text("owner").notNull(),
    classroomId: text("classroom_id")
      .notNull()
      .references(() => classrooms.id, { onDelete: "cascade" }),
    tagLower: text("tag_lower").notNull(),
    displayTag: text("display_tag").notNull(),
    isActive: integer("is_active").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.tagLower, t.classroomId] }),
    index("idx_classroom_tags_owner_active_tag")
      .on(t.owner, t.tagLower, t.displayTag)
      .where(sql`${t.isActive} = 1`),
    index("idx_classroom_tags_owner_classroom").on(t.owner, t.classroomId),
  ],
);
export const segments = sqliteTable(
  "segments",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    classroomId: text("classroom_id")
      .notNull()
      .references(() => classrooms.id),
    owner: text("owner").notNull(),
    offsetMs: integer("offset_ms").notNull(),
    english: text("english").notNull(),
    chinese: text("chinese").notNull().default(""),
    translationGroup: text("translation_group").notNull().default("[]"),
    translationAnchorId: text("translation_anchor_id"),
    speaker: text("speaker"),
    manuallyEdited: integer("manually_edited").notNull().default(0),
    bookmarked: integer("bookmarked").notNull().default(0),
  },
  (t) => [
    index("idx_segments_classroom_seq").on(t.classroomId, t.seq),
    index("idx_segments_classroom_anchor").on(
      t.classroomId,
      t.translationAnchorId,
    ),
    index("idx_segments_owner_classroom_seq").on(
      t.owner,
      t.classroomId,
      t.seq,
    ),
  ],
);
export const retiredSegments = sqliteTable(
  "retired_segments",
  {
    id: text("id").primaryKey(),
    classroomId: text("classroom_id")
      .notNull()
      .references(() => classrooms.id),
    owner: text("owner").notNull(),
    anchorId: text("anchor_id").notNull(),
    retiredAt: text("retired_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    index("idx_retired_segments_owner_classroom").on(t.owner, t.classroomId),
  ],
);
export const analyses = sqliteTable(
  "analyses",
  {
    id: text("id").primaryKey(),
    classroomId: text("classroom_id")
      .notNull()
      .references(() => classrooms.id),
    owner: text("owner").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_analyses_classroom_created").on(t.classroomId, t.createdAt),
    index("idx_analyses_owner_classroom_created").on(
      t.owner,
      t.classroomId,
      desc(t.createdAt),
    ),
  ],
);
export const chatMessages = sqliteTable(
  "chat_messages",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    classroomId: text("classroom_id")
      .notNull()
      .references(() => classrooms.id),
    owner: text("owner").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    model: text("model"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_chat_messages_classroom_seq").on(t.classroomId, t.seq),
    index("idx_chat_messages_owner_classroom_seq").on(
      t.owner,
      t.classroomId,
      t.seq,
    ),
  ],
);
export const providerUsage = sqliteTable(
  "provider_usage",
  {
    id: text("id").primaryKey(),
    classroomId: text("classroom_id").references(() => classrooms.id),
    owner: text("owner").notNull(),
    endpoint: text("endpoint").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    totalTokens: integer("total_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    audioTokens: integer("audio_tokens"),
    latencyMs: integer("latency_ms"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_provider_usage_classroom_created").on(
      t.classroomId,
      t.createdAt,
    ),
    index("idx_provider_usage_owner_created").on(t.owner, t.createdAt),
    index("idx_provider_usage_owner_classroom_created").on(
      t.owner,
      t.classroomId,
      t.createdAt,
    ),
  ],
);
