import { z } from "zod";
import { body, handle, identifier, json, sameOrigin, user } from "@/lib/server";
import { updateSegment } from "@/lib/classroom-store";

const patchSegmentSchema = z
  .object({
    english: z.string().trim().min(1).max(12000),
    chinese: z.string().max(16000),
    expected_segments_revision: z.number().int().nonnegative().optional(),
    expected_english: z.string().max(12000).optional(),
    expected_chinese: z.string().max(16000).optional(),
  })
  .strict();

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
