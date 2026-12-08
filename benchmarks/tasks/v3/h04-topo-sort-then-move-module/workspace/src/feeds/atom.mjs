import { slugify, titleCase } from "../util/strings.mjs";

export function atom(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
