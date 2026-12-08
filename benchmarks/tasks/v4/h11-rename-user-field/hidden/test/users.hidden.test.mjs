import { test } from "node:test";
import assert from "node:assert/strict";
import { createUser } from "../src/models/user.mjs";
import { toCsv } from "../src/serializers/csv.mjs";
import { profileTitle } from "../src/views/profile.mjs";
import { findByName } from "../src/search.mjs";

const users = [createUser({ id: 1, username: "ada" }), createUser({ id: 2, username: "lin" })];

test("csv header and rows", () => assert.equal(toCsv(users), "id,username\n1,ada\n2,lin"));
test("profile title", () => assert.equal(profileTitle(users[1]), "Profile: lin"));
test("search", () => assert.deepEqual(findByName(users, "ada"), [users[0]]));
test("username is required", () => assert.throws(() => createUser({ id: 3 }), { message: "username is required" }));
