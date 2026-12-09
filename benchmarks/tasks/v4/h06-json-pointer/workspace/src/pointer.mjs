/**
 * JSON Pointer (RFC 6901) access.
 *
 * - "" is the whole document. Any other pointer must start with "/" (else throw Error("invalid pointer: <pointer>")).
 *   It is split on "/" into tokens; in each token "~1" means "/" and "~0" means "~" (decode "~1" first); a "~"
 *   followed by anything else is an invalid pointer.
 * - On an object a token is an own property name. On an array a token must be "0" or a decimal number without
 *   leading zeros, below the array's length.
 *
 * getPointer(doc, pointer): the value, or throw Error("not found: <pointer>").
 * setPointer(doc, pointer, value): a NEW document with the value set; `doc` itself is never modified (copy the
 *   objects and arrays along the path). The parent must exist (else Error("not found: <pointer>")). On an object
 *   the key is created or replaced. On an array the token must be an existing index (replace) or "-" (append).
 *   setPointer(doc, "", value) returns value.
 */
export function getPointer(doc, pointer) {
  throw new Error("not implemented");
}

export function setPointer(doc, pointer, value) {
  throw new Error("not implemented");
}
