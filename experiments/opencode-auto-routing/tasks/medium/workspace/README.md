# limiter

A per-key sliding-window rate limiter. `src/limiter.js` must export `createLimiter`.

## `createLimiter(options)`

| option | type | required | meaning |
|---|---|---|---|
| `limit` | integer ≥ 1 | yes | hits allowed per key in any window |
| `windowMs` | integer ≥ 1 | yes | window length in milliseconds |
| `now` | `() => number` | no | clock in milliseconds; defaults to `Date.now` |

An option that is missing, not an integer or below its minimum throws a `RangeError` whose
message contains the option's name (`limit` or `windowMs`). A `now` that is given but is not a
function throws a `TypeError`.

It returns a limiter with the methods below. Every method that takes a `key` throws a
`TypeError` when the key is not a non-empty string.

### Sliding window

A hit recorded at time `t` counts against its key while `now() - t < windowMs`; it stops
counting at exactly `t + windowMs`. Keys are independent of each other.

### `tryAcquire(key)` → `boolean`

If the key has fewer than `limit` hits that still count, records a hit at `now()` and returns
`true`. Otherwise records nothing and returns `false`.

### `remaining(key)` → `number`

How many hits `tryAcquire(key)` would still allow right now (`limit` for an unknown key).
Records nothing.

### `retryAfter(key)` → `number`

Milliseconds until `tryAcquire(key)` would return `true`: `0` when it would now, otherwise the
time until the oldest counting hit stops counting. Records nothing.

### `reset(key?)`

With a key, forgets that key's hits. Without one, forgets every key.

### `size()` → `number`

The number of keys that have at least one hit that still counts. Keys whose hits have all
expired must not be counted (and should not be kept in memory forever).
