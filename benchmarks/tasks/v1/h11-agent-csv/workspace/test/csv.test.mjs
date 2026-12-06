import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCSV, toObjects } from "../src/csv.mjs";

test("simple rows, trailing newline", () => {
  assert.deepEqual(parseCSV("a,b,c\n1,2,3\n"), [["a", "b", "c"], ["1", "2", "3"]]);
});

test("CRLF line endings", () => {
  assert.deepEqual(parseCSV("a,b\r\n1,2\r\n"), [["a", "b"], ["1", "2"]]);
});

test("quoted fields with commas, escaped quotes and newlines", () => {
  const text = 'name,quote\n"Smith, J.","He said ""hi"""\n"multi\nline",x';
  assert.deepEqual(parseCSV(text), [["name", "quote"], ["Smith, J.", 'He said "hi"'], ["multi\nline", "x"]]);
});

test("empty fields", () => {
  assert.deepEqual(parseCSV("a,,c\n,,"), [["a", "", "c"], ["", "", ""]]);
  assert.deepEqual(parseCSV(""), []);
});

test("toObjects", () => {
  assert.deepEqual(toObjects(parseCSV('id,name\n1,"Doe, Jane"\n2,Bob\n')), [{ id: "1", name: "Doe, Jane" }, { id: "2", name: "Bob" }]);
});
