import { test } from "node:test";
import assert from "node:assert/strict";
import { id0 } from "../src/index.mjs";
import { id1 } from "../src/a.mjs";
import { id2 } from "../src/b.mjs";
import { id3 } from "../src/c.mjs";
import { id4 } from "../src/util/one.mjs";
import { id5 } from "../src/util/two.mjs";
import { id6 } from "../src/util/three.mjs";
import { id7 } from "../src/io/read.mjs";
import { id8 } from "../src/io/write.mjs";

test("every module loads", () => {
  assert.deepEqual([id0, id1, id2, id3, id4, id5, id6, id7, id8], ["src/index.mjs","src/a.mjs","src/b.mjs","src/c.mjs","src/util/one.mjs","src/util/two.mjs","src/util/three.mjs","src/io/read.mjs","src/io/write.mjs"]);
});
