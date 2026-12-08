import { slugify, titleCase } from "../util/text.mjs";

export function normalize(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
