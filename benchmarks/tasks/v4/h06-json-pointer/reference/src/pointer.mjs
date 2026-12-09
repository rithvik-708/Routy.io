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
function tokens(pointer) {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new Error(`invalid pointer: ${pointer}`);
  return pointer
    .slice(1)
    .split("/")
    .map((t) => {
      if (/~[^01]|~$/.test(t)) throw new Error(`invalid pointer: ${pointer}`);
      return t.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

const isIndex = (t, arr) => /^(0|[1-9]\d*)$/.test(t) && Number(t) < arr.length;

function child(node, t, pointer) {
  if (Array.isArray(node)) {
    if (!isIndex(t, node)) throw new Error(`not found: ${pointer}`);
    return node[Number(t)];
  }
  if (node !== null && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, t)) return node[t];
  throw new Error(`not found: ${pointer}`);
}

export function getPointer(doc, pointer) {
  let node = doc;
  for (const t of tokens(pointer)) node = child(node, t, pointer);
  return node;
}

export function setPointer(doc, pointer, value) {
  const ts = tokens(pointer);
  if (ts.length === 0) return value;
  const put = (node, i) => {
    const t = ts[i];
    const last = i === ts.length - 1;
    if (Array.isArray(node)) {
      const copy = [...node];
      if (last && t === "-") copy.push(value);
      else {
        if (!isIndex(t, node)) throw new Error(`not found: ${pointer}`);
        copy[Number(t)] = last ? value : put(node[Number(t)], i + 1);
      }
      return copy;
    }
    if (node === null || typeof node !== "object") throw new Error(`not found: ${pointer}`);
    if (!last && !Object.prototype.hasOwnProperty.call(node, t)) throw new Error(`not found: ${pointer}`);
    return { ...node, [t]: last ? value : put(node[t], i + 1) };
  };
  return put(doc, 0);
}
