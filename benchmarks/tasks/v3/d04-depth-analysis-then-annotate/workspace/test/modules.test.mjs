import { test } from "node:test";
import assert from "node:assert/strict";
import * as f0 from "../src/main.mjs";
import * as f1 from "../src/app.mjs";
import * as f2 from "../src/config.mjs";
import * as f3 from "../src/routes/home.mjs";
import * as f4 from "../src/routes/admin.mjs";
import * as f5 from "../src/views/page.mjs";
import * as f6 from "../src/lib/auth.mjs";
import * as f7 from "../src/lib/html.mjs";
import * as f8 from "../src/lib/env.mjs";
import * as f9 from "../src/tools/migrate.mjs";
import * as f10 from "../src/tools/seed.mjs";

test("every module still loads and exports its name", () => {
  const all = [f0, f1, f2, f3, f4, f5, f6, f7, f8, f9, f10];
  assert.equal(all.length, 11);
  for (const m of all) assert.ok(Object.keys(m).some((k) => k.endsWith("Name")));
});
