import { slugify, titleCase } from "../util/text.mjs";

export function create(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
