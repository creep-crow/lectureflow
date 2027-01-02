import { z } from "zod";
import { body, handle, identifier, json, sameOrigin, user } from "@/lib/server";
import { readSegmentGroup, updateSegment } from "@/lib/classroom-store";

import {
  MAX_SEGMENT_GROUP_QUERY_MEMBER_IDS,
  SPEAKER_ID_RE,
} from "@/lib/classroom-types";

function parseExtraMemberIds(req: Request, segmentId: string): string[] {
  const rawValues = new URL(req.url).searchParams
    .getAll("member_ids")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  const parsed: string[] = [];
  const seen = new Set<string>([segmentId]);
  for (const raw of rawValues) {
    // Stop parsing once the per-request cap is reached so excess query values
    // never consume validation work or enter SQL.
    if (parsed.length >= MAX_SEGMENT_GROUP_QUERY_MEMBER_IDS) break;
    const memberId = identifier.parse(raw);
    if (seen.has(memberId)) continue;
    seen.add(memberId);
    parsed.push(memberId);
  }
  return parsed;
}

export const GET = (
  req: Request,
  ctx: { params: Promise<{ id: string; segmentId: string }> },
) =>
  handle(async () => {
    const owner = user(req);
    const params = await ctx.params;
    const id = identifier.parse(params.id);
    const segmentId = identifier.parse(params.segmentId);
    const extraMemberIds = parseExtraMemberIds(req, segmentId);
    return json(await readSegmentGroup(owner, id, segmentId, extraMemberIds));
  });

const patchSegmentSchema = z
  .object({
    english: z.string().trim().min(1).max(12000).optional(),
    chinese: z.string().max(16000).optional(),
    speaker: z.string().regex(SPEAKER_ID_RE).nullable().optional(),
    bookmarked: z.boolean().optional(),
    expected_segments_revision: z.number().int().nonnegative().optional(),
    expected_english: z.string().max(12000).optional(),
    expected_chinese: z.string().max(16000).optional(),
  })
  .strict()
  .refine(
    (data) =>
      (data.english !== undefined && data.chinese !== undefined) ||
      (data.english === undefined &&
        data.chinese === undefined &&
        (data.speaker !== undefined || data.bookmarked !== undefined)),
    {
      message: "请提供完整的英文和中文内容，或提供要更新的发言人或收藏状态。",
    },
  );

export const PATCH = (
  req: Request,
  ctx: { params: Promise<{ id: string; segmentId: string }> },
) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const params = await ctx.params;
    const id = identifier.parse(params.id);
    const segmentId = identifier.parse(params.segmentId);
    const data = patchSegmentSchema.parse(await body(req, 256000));
    return json(await updateSegment(owner, id, segmentId, data));
  });
