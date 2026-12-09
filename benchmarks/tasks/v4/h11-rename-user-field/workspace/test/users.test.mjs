import { test } from "node:test";
import assert from "node:assert/strict";
import { createUser } from "../src/models/user.mjs";
import { toJson } from "../src/serializers/json.mjs";

test("a user serialises with username", () => {
  assert.equal(toJson(createUser({ id: 1, username: "ada" })), '{"id":1,"username":"ada"}');
});
