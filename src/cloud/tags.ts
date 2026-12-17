/** Request tag (contract C11.3): 1-64 chars of [A-Za-z0-9._:-], for "spend by feature". */
export const TAG_HEADER = "x-routy-tag";
const TAG_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** The request's tag: null when the header is absent, "invalid" when it must be ignored with a warning. */
export function parseTag(header: string | string[] | undefined): { tag: string | null; invalid: boolean } {
  if (header === undefined) return { tag: null, invalid: false };
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && TAG_PATTERN.test(value) ? { tag: value, invalid: false } : { tag: null, invalid: true };
}
