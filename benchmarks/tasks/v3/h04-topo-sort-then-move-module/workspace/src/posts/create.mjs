import { slugify, titleCase } from "../util/strings.mjs";

export function create(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
