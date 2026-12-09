# fetcher

A small HTTP fetcher.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind |
| `LOG_LEVEL` | `info` | Log verbosity |
| `MAX_BODY_KB` | `512` | Largest accepted request body |
| `CACHE_DIR` | `.cache` | Directory for cached responses |
| `REQUEST_TIMEOUT_MS` | `30000` | Upstream request timeout |

## Development

Run `npm test`.
