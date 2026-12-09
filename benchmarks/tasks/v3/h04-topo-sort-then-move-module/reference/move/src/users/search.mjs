import { slugify, titleCase } from "../util/text.mjs";

export function search(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
