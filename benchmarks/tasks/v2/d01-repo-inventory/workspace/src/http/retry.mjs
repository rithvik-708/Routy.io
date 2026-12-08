import { fetchJson, MAX_RETRIES } from "./client.mjs";

export async function fetchWithRetry(path) {
  let lastErr;
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await fetchJson(path);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}
