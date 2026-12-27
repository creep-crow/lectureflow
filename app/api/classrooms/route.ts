import { z } from "zod";
import { body, handle, identifier, json, sameOrigin, user } from "@/lib/server";
import {
  listClassrooms,
  createClassroom,
  managedClassrooms,
} from "@/lib/classroom-store";
import {
  MAX_CLASSROOM_TAG_LENGTH,
  MAX_CLASSROOM_TAGS_COUNT,
  UNFILED_FOLDER_ID,
} from "@/lib/classroom-types";
const folderFilterSchema = z.union([
  z.literal(""),
  z.literal(UNFILED_FOLDER_ID),
  identifier,
]);
const tagsInputSchema = z
  .array(z.string().trim().max(MAX_CLASSROOM_TAG_LENGTH))
  .max(MAX_CLASSROOM_TAGS_COUNT);
export const GET = (req: Request) =>
  handle(async () => {
    const owner = user(req);
    const url = new URL(req.url);
    if (url.searchParams.get("manage") === "1") {
      const offset = z.coerce
        .number()
        .int()
        .min(0)
        .max(1000000)
        .parse(url.searchParams.get("offset") || 0);
      const query = z
        .string()
        .max(160)
        .parse(url.searchParams.get("q") || "");
      const view = z
        .enum(["active", "trash"])
        .parse(url.searchParams.get("view") || "active");
      const scope = z
        .enum(["all", "transcript", "notes", "summary"])
        .parse(url.searchParams.get("scope") || "all");
      const folderId = folderFilterSchema.parse(
        url.searchParams.get("folderId") || "",
      );
      const tag = z
        .string()
        .max(64)
        .parse(url.searchParams.get("tag") || "");
      return json(
        await managedClassrooms(owner, view === "trash", query, offset, scope, {
          folderId,
          tag,
        }),
      );
    }
    return json({ classrooms: await listClassrooms(owner) });
  });
export const POST = (req: Request) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const data = z
      .object({
        title: z.string().trim().min(1).max(160),
        folder_id: identifier.nullable().optional(),
        tags: tagsInputSchema.optional(),
      })
      .strict()
      .parse(await body(req));
    return json(
      await createClassroom(owner, data.title, {
        folder_id: data.folder_id,
        tags: data.tags,
      }),
      201,
    );
  });
