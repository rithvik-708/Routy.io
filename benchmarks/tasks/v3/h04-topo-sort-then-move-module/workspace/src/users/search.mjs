import { slugify, titleCase } from "../util/strings.mjs";

export function search(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
