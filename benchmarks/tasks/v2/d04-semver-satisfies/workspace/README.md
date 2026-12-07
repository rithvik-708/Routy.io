# mini-semver

`satisfies(version, range)` returns true when `version` matches `range`.

Range grammar (no prerelease versions):

- Exact: `1.2.3` (also `=1.2.3`).
- Comparators: `>1.2.3`, `>=1.2.3`, `<1.2.3`, `<=1.2.3`.
- Wildcards: `1.2.x` / `1.2.*` means >=1.2.0 <1.3.0; `1.x` / `1` means >=1.0.0 <2.0.0; `*` or `x` matches anything.
- Tilde: `~1.2.3` means >=1.2.3 <1.3.0; `~1.2` means >=1.2.0 <1.3.0; `~1` means >=1.0.0 <2.0.0.
- Caret (allows changes that do not modify the left-most non-zero part):
  `^1.2.3` means >=1.2.3 <2.0.0; `^0.2.3` means >=0.2.3 <0.3.0; `^0.0.3` means >=0.0.3 <0.0.4.
- AND: comparators separated by whitespace must all match, e.g. `>=1.2.0 <1.5.0`.
- OR: `||` separates alternatives; the range matches if any alternative matches.

Only the forms listed above are valid. Anything else (for example `~>1.2`, a four-part version, or an operator with no version) is invalid and throws TypeError.
