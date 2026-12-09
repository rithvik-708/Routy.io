import { test } from "node:test";
import assert from "node:assert/strict";
import { create as u0 } from "../src/posts/create.mjs";
import { render as u1 } from "../src/posts/render.mjs";
import { profile as u2 } from "../src/users/profile.mjs";
import { search as u3 } from "../src/users/search.mjs";
import { normalize as u4 } from "../src/tags/normalize.mjs";
import { rss as u5 } from "../src/feeds/rss.mjs";
import { atom as u6 } from "../src/feeds/atom.mjs";

test("every importer still works", () => {
  for (const u of [u0, u1, u2, u3, u4, u5, u6]) assert.deepEqual(u("hello world"), { slug: "hello-world", title: "Hello World" });
});
