const escapeRe = (c) => c.replace(/[.*+?^$(){}|[\]\\\/]/g, "\\$&");

export function toRegExp(pattern) {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const atStart = i === 0 || pattern[i - 1] === "/";
        const atEnd = i + 2 === pattern.length || pattern[i + 2] === "/";
        if (atStart && atEnd) {
          if (i + 2 === pattern.length) {
            re += ".*";
            i += 2;
          } else {
            re += "(?:[^/]*/)*";
            i += 3;
          }
          continue;
        }
        re += "[^/]*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i++;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i++;
      continue;
    }
    if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) throw new SyntaxError("unclosed [ in " + pattern);
      let body = pattern.slice(i + 1, end);
      let neg = false;
      if (body.startsWith("!")) {
        neg = true;
        body = body.slice(1);
      }
      if (body === "") throw new SyntaxError("empty bracket in " + pattern);
      re += "(?!/)[" + (neg ? "^" : "") + body.replace(/[\\\]^]/g, "\\$&") + "]";
      i = end + 1;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= pattern.length) throw new SyntaxError("trailing escape in " + pattern);
      re += escapeRe(pattern[i + 1]);
      i += 2;
      continue;
    }
    re += escapeRe(c);
    i++;
  }
  return new RegExp(re + "$");
}

export function match(pattern, path) {
  return toRegExp(pattern).test(path);
}
