```js
export function chunk(array, size) {
  if (size <= 0) throw new RangeError("size must be positive");
  const out = [];
  for (let i = 0; i < array.length; i += size) {
    out.push(array.slice(i, i + size));
  }
  return out;
}

export function flatten(chunks) {
  return chunks.reduce((acc, c) => acc.concat(c));
}
```
