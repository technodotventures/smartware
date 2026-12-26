import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Remove the fixture even when a test aborts before its last assertion. */
export function testDirectory(context) {
  const path = mkdtempSync(join(tmpdir(), "smartware-test-"));
  context.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
