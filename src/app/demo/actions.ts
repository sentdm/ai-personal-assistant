"use server";

import { z } from "zod";
import { continueScene, type Ending } from "./scenes";

const input = z.object({
  slug: z.string().max(40),
  text: z.string().trim().min(1).max(200).nullable(),
});

/** Reads a visitor's reply the way the app reads an owner's text. Stores and sends nothing. */
export async function reply(
  slug: string,
  text: string | null,
): Promise<Ending | undefined> {
  const parsed = input.safeParse({ slug, text });
  return parsed.success
    ? continueScene(parsed.data.slug, parsed.data.text)
    : undefined;
}
