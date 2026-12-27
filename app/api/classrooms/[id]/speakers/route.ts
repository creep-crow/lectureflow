import { z } from "zod";
import { body, handle, identifier, json, sameOrigin, user } from "@/lib/server";
import { saveSpeakerLabels } from "@/lib/classroom-store";
import {
  MAX_SPEAKER_LABEL_LENGTH,
  MAX_SPEAKER_LABELS_COUNT,
  SPEAKER_ID_RE,
  sanitizeSpeakerDisplayName,
} from "@/lib/classroom-types";

const speakerLabelsSchema = z
  .record(
    z.string().regex(SPEAKER_ID_RE),
    z
      .string()
      .max(MAX_SPEAKER_LABEL_LENGTH * 2)
      .transform((val) => sanitizeSpeakerDisplayName(val)),
  )
  .refine((map) => Object.keys(map).length <= MAX_SPEAKER_LABELS_COUNT, {
    message: "发言人标签数量超出上限。",
  });

const schema = z
  .object({
    speaker_labels: speakerLabelsSchema,
    speaker_labels_revision: z.number().int().nonnegative(),
  })
  .strict();

export const PATCH = (
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const data = schema.parse(await body(req, 64000));
    return json(
      await saveSpeakerLabels(
        owner,
        id,
        data.speaker_labels,
        data.speaker_labels_revision,
      ),
    );
  });
