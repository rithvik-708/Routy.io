```js
export function parseDuration(input) {
  if (typeof input !== "string") throw new TypeError("expected a string");
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(input);
  if (!m || input === "") throw new Error("invalid duration");
  const [, h = "0", mi = "0", s = "0"] = m;
  return Number(h) * 3600 + Number(mi) * 60 + Number(s);
}
```
