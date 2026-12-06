// Converts text to a URL slug.
export function slugify(input, options = {}) {
  return input.toLowerCase().replace(/ /g, "-");
}
