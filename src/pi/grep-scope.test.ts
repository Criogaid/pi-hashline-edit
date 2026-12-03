import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ListedFiles } from "./grep-scope.ts";

test("listed file disappears → another spelling needs a verified file identity", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-listed-file-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "Note.txt");
  const listed = new ListedFiles();
  await writeFile(path, "example\n");
  listed.add(path);
  await unlink(path);

  assert.equal(await listed.has(join(directory, "note.txt")), false);
});
