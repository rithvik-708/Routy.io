import { test } from "node:test";
import assert from "node:assert/strict";
import { addBusinessDays } from "../src/calendar.mjs";

test("skips weekends", () => assert.equal(addBusinessDays("2026-11-13", 1), "2026-11-16"));
test("skips holidays", () => assert.equal(addBusinessDays("2026-12-24", 1, ["2026-12-25"]), "2026-12-28"));
