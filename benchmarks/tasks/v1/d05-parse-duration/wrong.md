```js
export function parseDuration(input) {
  let total = 0;
  for (const [, n, u] of String(input).matchAll(/(\d+(?:\.\d+)?)([hms])/g)) total += Number(n) * { h: 3600, m: 60, s: 1 }[u];
  return total;
}
```
