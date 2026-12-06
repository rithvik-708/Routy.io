# mini-glob

`match(pattern, path)` returns true when the whole `path` matches `pattern` (case-sensitive). Paths use `/`.

- `?` matches exactly one character except `/`.
- `*` matches any run of characters (including none) except `/`.
- `**` as a whole path segment matches zero or more whole segments: `a/**/b` matches `a/b`, `a/x/b` and
  `a/x/y/b`; a leading `**/` matches at any depth (`**/x.js` matches `x.js` and `a/b/x.js`); a trailing
  `/**` matches everything below (`src/**` matches `src/a` and `src/a/b.js`); `**` alone matches any path.
  `**` that is not a whole segment (e.g. `a**b`) behaves like `*`.
- `[abc]`, `[a-z]` match one character from the set or range; `[!abc]` matches one character NOT in the set.
  A bracket expression never matches `/`. An unclosed `[` throws SyntaxError.
- A backslash escapes the next character so it matches literally (e.g. backslash-star matches `*`). A trailing
  backslash throws SyntaxError.
- Every other character matches itself (`.`, `+`, `(` and so on are not special).
