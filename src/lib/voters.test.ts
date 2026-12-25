import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { attendeeNameSchema, duplicateVoterIds } from "~/lib/voters";

describe("voter names", () => {
  it("rejects whitespace but accepts single-word and non-Latin names", () => {
    for (const name of [null, "", "  \t\n"])
      assert.equal(attendeeNameSchema.safeParse(name).success, false);
    assert.equal(attendeeNameSchema.parse("  陈伟  "), "陈伟");
    assert.equal(attendeeNameSchema.parse("Cher"), "Cher");
  });

  it("flags every matching name, ignoring case and spacing, but not blank or merely similar names", () => {
    assert.deepEqual(
      duplicateVoterIds([
        { id: "one", name: "Ada Lovelace" },
        { id: "two", name: " ada   LOVELACE " },
        { id: "three", name: "Ada Love" },
        { id: "four", name: null },
        { id: "five", name: "  " },
        { id: "six", name: "José" },
        { id: "seven", name: "Jose\u0301" },
      ]),
      new Set(["one", "two", "six", "seven"]),
    );
  });
});
