import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnvFile } from "../src/parse.mjs";
import { loadConfig } from "../src/config.mjs";

test("parses simple pairs", () => {
  assert.deepEqual(parseEnvFile("A=1\nB=two"), { A: "1", B: "two" });
});

test("ignores blank lines and comments, handles CRLF", () => {
  assert.deepEqual(parseEnvFile("# comment\n\nA=1\r\n  \nB=2\n"), { A: "1", B: "2" });
});

test("keeps '=' inside values and strips quotes", () => {
  assert.deepEqual(parseEnvFile('URL=postgres://u:p@h/db?x=1\nNAME="Routy App"\nQ=\'single\''), {
    URL: "postgres://u:p@h/db?x=1",
    NAME: "Routy App",
    Q: "single",
  });
});

test("loadConfig applies types and defaults", () => {
  assert.deepEqual(loadConfig(""), { port: 8080, host: "localhost", debug: false });
  assert.deepEqual(loadConfig("PORT=3000\nHOST=0.0.0.0\nDEBUG=TRUE"), { port: 3000, host: "0.0.0.0", debug: true });
  assert.deepEqual(loadConfig("DEBUG=1"), { port: 8080, host: "localhost", debug: true });
  assert.deepEqual(loadConfig("DEBUG=false\nPORT=81"), { port: 81, host: "localhost", debug: false });
});
