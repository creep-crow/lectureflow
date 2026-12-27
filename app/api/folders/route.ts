import { z } from "zod";
import { body, handle, json, sameOrigin, user } from "@/lib/server";
import { createFolder, listFolders } from "@/lib/classroom-store";
import { MAX_FOLDER_NAME_LENGTH } from "@/lib/classroom-types";

export const GET = (req: Request) =>
  handle(async () => {
    const owner = user(req);
    return json(await listFolders(owner));
  });

export const POST = (req: Request) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const { name } = z
      .object({
        name: z.string().trim().min(1).max(MAX_FOLDER_NAME_LENGTH),
      })
      .strict()
      .parse(await body(req));
    return json(await createFolder(owner, name), 201);
  });
