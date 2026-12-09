import { slugify, titleCase } from "../util/strings.mjs";

export function rss(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
