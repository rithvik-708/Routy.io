import { slugify, titleCase } from "../util/strings.mjs";

export function profile(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
