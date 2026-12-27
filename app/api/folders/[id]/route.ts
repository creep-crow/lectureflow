import { z } from "zod";
import { body, handle, identifier, json, sameOrigin, user } from "@/lib/server";
import { deleteFolder, renameFolder } from "@/lib/classroom-store";
import { MAX_FOLDER_NAME_LENGTH } from "@/lib/classroom-types";

type Context = { params: Promise<{ id: string }> };

export const PUT = (req: Request, ctx: Context) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const { name } = z
      .object({
        name: z.string().trim().min(1).max(MAX_FOLDER_NAME_LENGTH),
      })
      .strict()
      .parse(await body(req));
    return json(await renameFolder(owner, id, name));
  });

export const DELETE = (req: Request, ctx: Context) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    return json(await deleteFolder(owner, id));
  });
