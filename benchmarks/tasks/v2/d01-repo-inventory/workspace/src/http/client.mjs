export const MAX_RETRIES = 4;
export const BASE_URL = "https://metrics.internal";

export async function fetchJson(path) {
  const res = await fetch(BASE_URL + path);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}
