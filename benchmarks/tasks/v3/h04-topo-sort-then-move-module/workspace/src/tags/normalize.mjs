import { slugify, titleCase } from "../util/strings.mjs";

export function normalize(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
