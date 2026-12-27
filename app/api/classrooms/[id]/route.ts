import { z } from "zod";
import { body, handle, identifier, json, sameOrigin, user } from "@/lib/server";
import {
  readClassroom,
  readClassroomPoll,
  saveNotes,
  renameClassroom,
  deleteClassroom,
} from "@/lib/classroom-store";
import {
  MAX_CLASSROOM_TAG_LENGTH,
  MAX_CLASSROOM_TAGS_COUNT,
} from "@/lib/classroom-types";
type Context = { params: Promise<{ id: string }> };
export const PUT = (req: Request, ctx: Context) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req),
      id = identifier.parse((await ctx.params).id);
    const data = z
      .object({
        title: z.string().trim().min(1).max(160),
        revision: z.number().int().nonnegative(),
        folder_id: identifier.nullable().optional(),
        tags: z
          .array(z.string().trim().max(MAX_CLASSROOM_TAG_LENGTH))
          .max(MAX_CLASSROOM_TAGS_COUNT)
          .optional(),
      })
      .strict()
      .parse(await body(req));
    return json(
      await renameClassroom(owner, id, data.title, data.revision, {
        ...(data.folder_id !== undefined ? { folder_id: data.folder_id } : {}),
        ...(data.tags !== undefined ? { tags: data.tags } : {}),
      }),
    );
  });
export const DELETE = (req: Request, ctx: Context) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req),
      id = identifier.parse((await ctx.params).id);
    const data = z
      .object({ revision: z.number().int().nonnegative() })
      .strict()
      .parse(await body(req));
    return json(await deleteClassroom(owner, id, data.revision));
  });
export const GET = (req: Request, ctx: Context) =>
  handle(async () => {
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const url = new URL(req.url);
    const segmentsParam = url.searchParams.get("segments");
    const knownRevisionParam = url.searchParams.get("knownRevision");
    const knownSegmentsRevisionParam = url.searchParams.get(
      "knownSegmentsRevision",
    );
    const knownSpeakerLabelsRevisionParam = url.searchParams.get(
      "knownSpeakerLabelsRevision",
    );
    const knownAnalysisCountParam = url.searchParams.get("knownAnalysisCount");
    if (
      segmentsParam === "0" &&
      knownRevisionParam !== null &&
      knownAnalysisCountParam !== null
    ) {
      const nonNegativeIntString = z.string().regex(/^\d+$/).transform(Number);
      const known = z
        .object({
          revision: nonNegativeIntString,
          segmentsRevision: nonNegativeIntString.optional(),
          speakerLabelsRevision: nonNegativeIntString.optional(),
          analysisCount: nonNegativeIntString,
          latestAnalysisId: z.string().max(256),
        })
        .parse({
          revision: knownRevisionParam,
          ...(knownSegmentsRevisionParam !== null
            ? { segmentsRevision: knownSegmentsRevisionParam }
            : {}),
          ...(knownSpeakerLabelsRevisionParam !== null
            ? { speakerLabelsRevision: knownSpeakerLabelsRevisionParam }
            : {}),
          analysisCount: knownAnalysisCountParam,
          latestAnalysisId: url.searchParams.get("knownLatestAnalysisId") ?? "",
        });
      return json(await readClassroomPoll(owner, id, known));
    }
    const cursor = z.coerce
      .number()
      .int()
      .nonnegative()
      .parse(url.searchParams.get("cursor") || 0);
    const limitParam = url.searchParams.get("limit");
    const requestedLimit =
      limitParam === null
        ? 100
        : z
            .string()
            .regex(/^\d+$/)
            .transform(Number)
            .pipe(z.number().int().min(1).max(1000))
            .parse(limitParam);
    const includeMeta = url.searchParams.get("meta") !== "0";
    return json(
      await readClassroom(
        owner,
        id,
        cursor,
        segmentsParam === "0" ? 0 : requestedLimit,
        includeMeta,
      ),
    );
  });
export const PATCH = (req: Request, ctx: Context) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const data = z
      .object({
        notes: z.string().max(100000),
        revision: z.number().int().nonnegative(),
      })
      .strict()
      .parse(await body(req, 512000));
    return json(await saveNotes(owner, id, data.notes, data.revision));
  });
