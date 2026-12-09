import { slugify, titleCase } from "../util/text.mjs";

export function rss(input) {
  return { slug: slugify(input), title: titleCase(input) };
}
