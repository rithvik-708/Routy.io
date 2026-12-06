import { test } from "node:test";
import assert from "node:assert/strict";
import { getUserName } from "../src/users/names.mjs";
import { reportLine } from "../src/report.mjs";

test("names", () => {
  assert.equal(getUserName({ first: "Ada", last: "Lovelace" }), "Ada Lovelace");
  assert.equal(getUserName({ nickname: "ada" }), "ada");
  assert.equal(getUserName({}), "anonymous");
});
test("report", () => assert.equal(reportLine({ first: "Ada" }, 3), "Ada: 3"));
