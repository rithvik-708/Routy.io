import { slugify, titleCase } from "../util/text.mjs";

export function profile(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
