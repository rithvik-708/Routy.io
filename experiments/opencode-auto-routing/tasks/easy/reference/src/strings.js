/** Upper-cases the first character of a string. */
export function capitalize(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Lower-case, trimmed, runs of anything but a-z / 0-9 turned into one hyphen, no hyphen at either end. */
export function slugify(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
