import { z } from "zod";

export const attendeeNameSchema = z
  .string()
  .trim()
  .min(1, "Please enter your name")
  .max(100, "Please use a shorter name");

export function duplicateVoterIds(
  voters: { id: string; name: string | null }[],
) {
  const idsByName = new Map<string, string[]>();
  for (const voter of voters) {
    const name = voter.name
      ?.normalize("NFC")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    if (!name) continue;
    const ids = idsByName.get(name);
    if (ids) ids.push(voter.id);
    else idsByName.set(name, [voter.id]);
  }
  return new Set(
    [...idsByName.values()].filter((ids) => ids.length > 1).flat(),
  );
}
