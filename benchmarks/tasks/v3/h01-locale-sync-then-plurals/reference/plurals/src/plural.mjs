/**
 * Pick the plural form for n in a locale and substitute "{n}".
 *
 * pluralize(locale, n, forms): forms maps plural categories ("zero", "one", "two", "few", "many",
 * "other") to strings; use forms[category] if present, else forms.other. Replace every "{n}" with n.
 * Categories (n is a non-negative number; "integer" means Number.isInteger(n)):
 *   en: "one" if n is 1, else "other".
 *   fr: "one" if n is an integer 0 or 1, else "other".
 *   ru: integers only, with i = n % 10 and j = n % 100:
 *         "one"  if i is 1 and j is not 11;
 *         "few"  if i is 2..4 and j is not 12..14;
 *         "many" otherwise (integers);
 *       non-integers are "other".
 *   ar: "zero" if n is 0; "one" if 1; "two" if 2; for other integers with j = n % 100:
 *         "few" if j is 3..10; "many" if j is 11..99; "other" otherwise;
 *       non-integers are "other".
 * Any other locale: throw RangeError("unsupported locale: <locale>").
 */
function category(locale, n) {
  const int = Number.isInteger(n);
  switch (locale) {
    case "en":
      return n === 1 ? "one" : "other";
    case "fr":
      return int && (n === 0 || n === 1) ? "one" : "other";
    case "ru": {
      if (!int) return "other";
      const i = n % 10;
      const j = n % 100;
      if (i === 1 && j !== 11) return "one";
      if (i >= 2 && i <= 4 && !(j >= 12 && j <= 14)) return "few";
      return "many";
    }
    case "ar": {
      if (!int) return "other";
      if (n === 0) return "zero";
      if (n === 1) return "one";
      if (n === 2) return "two";
      const j = n % 100;
      if (j >= 3 && j <= 10) return "few";
      if (j >= 11 && j <= 99) return "many";
      return "other";
    }
    default:
      throw new RangeError(`unsupported locale: ${locale}`);
  }
}

export function pluralize(locale, n, forms) {
  const c = category(locale, n);
  const text = forms[c] ?? forms.other;
  return text.split("{n}").join(String(n));
}
