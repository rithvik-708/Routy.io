```js
export function createLRU(capacity) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("bad");
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set(key, value) {
      map.set(key, value);
      if (map.size > capacity) map.delete(map.keys().next().value);
    },
    size: () => map.size,
  };
}
```
