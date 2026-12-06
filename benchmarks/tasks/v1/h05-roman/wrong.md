```js
const TABLE = [[1000, "M"], [500, "D"], [100, "C"], [50, "L"], [10, "X"], [5, "V"], [1, "I"]];
export function toRoman(n) {
  if (n < 1 || n > 3999) throw new RangeError("out of range");
  let out = "";
  for (const [v, s] of TABLE) while (n >= v) { out += s; n -= v; }
  return out;
}
```
