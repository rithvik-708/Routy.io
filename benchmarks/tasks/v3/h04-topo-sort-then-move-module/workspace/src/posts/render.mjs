import { slugify, titleCase } from "../util/strings.mjs";

export function render(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
