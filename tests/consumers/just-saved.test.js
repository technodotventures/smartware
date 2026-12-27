// The floors below are what 2.0 measured when they were set, less a small margin. They hold a line; they are not a
// target. Raise them when a change beats them. Never edit the questions to suit the engine: both sets were written by
// someone who had not seen it, and changes are chosen on `dev`, with `holdout` only checked afterwards.
import assert from "node:assert/strict";
import { test } from "node:test";
import { measure, readSet, SETS } from "./just-saved.mjs";

const floors = {
  // Out of 32 each. found: the note is in the first 8 results. quiet: an unrelated question returns nothing.
  dev: { found: 19, first: 13, at03: { found: 19, quiet: 15 }, at045: { found: 14, quiet: 29 } },
  holdout: { found: 22, first: 13, at03: { found: 22, quiet: 14 }, at045: { found: 16, quiet: 26 } },
};

for (const path of SETS) {
  const name = path.match(/(\w+)\.json$/)[1], floor = floors[name], set = readSet(path);
  test(`just saved, ${name}: notes are found at once and a threshold keeps unrelated questions quiet`, async (t) => {
    const open = await measure(set);
    const at03 = await measure(set, { minCoverage: 0.3 }), at045 = await measure(set, { minCoverage: 0.45 });
    for (const [label, r] of [["no threshold", open], ["0.3", at03], ["0.45", at045]]) {
      t.diagnostic(`${name}, ${label}: found ${r.found}/${r.saved.length}, first ${r.first}, unrelated left empty ${r.quiet}/${r.unrelated.length}`);
    }
    assert.ok(open.found >= floor.found, `found ${open.found}, floor ${floor.found}`);
    assert.ok(open.first >= floor.first, `first ${open.first}, floor ${floor.first}`);
    assert.ok(at03.found >= floor.at03.found && at03.quiet >= floor.at03.quiet, `at 0.3: found ${at03.found}, quiet ${at03.quiet}`);
    assert.ok(at045.found >= floor.at045.found && at045.quiet >= floor.at045.quiet, `at 0.45: found ${at045.found}, quiet ${at045.quiet}`);
  });
}
