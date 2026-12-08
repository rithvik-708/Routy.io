import { test } from "node:test";
import assert from "node:assert/strict";
import { displayName, getUserName } from "../src/users/names.mjs";
import * as index from "../src/index.mjs";
import { greeting } from "../src/email.mjs";
import { listUsers } from "../src/admin/list.mjs";

test("displayName", () => {
  assert.equal(displayName({ first: "Grace", last: "Hopper" }), "Grace Hopper");
  assert.equal(displayName({ last: "Hopper" }), "Hopper");
  assert.equal(displayName({}), "anonymous");
});
test("alias delegates", () => assert.equal(getUserName({ nickname: "gh" }), displayName({ nickname: "gh" })));
test("index exports displayName", () => {
  assert.equal(typeof index.displayName, "function");
  assert.equal(index.reportLine({ nickname: "z" }, 1), "z: 1");
});
test("callers unchanged", () => {
  assert.equal(greeting({ first: "Al" }), "Hi Al,");
  assert.deepEqual(listUsers([{ first: "b" }, { nickname: "a" }]), ["a", "b"]);
});
