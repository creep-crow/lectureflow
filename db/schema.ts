import { desc, sql } from "drizzle-orm";
import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
export const classrooms = sqliteTable(
  "classrooms",
  {
    id: text("id").primaryKey(),
    owner: text("owner").notNull(),
    title: text("title").notNull(),
    createdAt: text("created_at").notNull(),
    notes: text("notes").notNull().default(""),
    revision: integer("revision").notNull().default(0),
    segmentsRevision: integer("segments_revision").notNull().default(0),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("idx_classrooms_owner_created").on(t.owner, t.createdAt),
    index("idx_classrooms_owner_active_created")
      .on(t.owner, desc(t.createdAt), desc(t.id))
      .where(sql`${t.deletedAt} IS NULL`),
    index("idx_classrooms_owner_trash_deleted")
      .on(t.owner, desc(t.deletedAt), desc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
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
