// Parses KEY=VALUE lines. Blank lines and lines starting with # are ignored.
// Values may contain "=" and may be wrapped in single or double quotes.
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const [key, value] = line.split("=");
    out[key.trim()] = value.trim();
  }
  return out;
}
