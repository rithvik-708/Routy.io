import { slugify, titleCase } from "../util/text.mjs";

export function atom(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
