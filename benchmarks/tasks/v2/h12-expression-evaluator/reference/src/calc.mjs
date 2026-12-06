const FUNCS = {
  min: (a) => Math.min(...a),
  max: (a) => Math.max(...a),
  abs: (a) => {
    if (a.length !== 1) throw new SyntaxError("abs takes exactly one argument");
    return Math.abs(a[0]);
  },
};

function tokenize(s) {
  const out = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|([A-Za-z_]\w*)|([-+*/%^(),]))/y;
  let pos = 0;
  while (pos < s.length) {
    if (/^\s*$/.test(s.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(s);
    if (!m) throw new SyntaxError("unexpected character at " + pos);
    pos = re.lastIndex;
    if (m[1] !== undefined) out.push({ type: "num", n: Number(m[1]), v: m[1] });
    else if (m[2] !== undefined) out.push({ type: "id", v: m[2] });
    else out.push({ type: "op", v: m[3] });
  }
  if (out.length === 0) throw new SyntaxError("empty expression");
  return out;
}

export function evaluate(expression, vars = {}) {
  const toks = tokenize(expression);
  let i = 0;
  const peek = () => toks[i];
  const isOp = (v) => peek() !== undefined && peek().type === "op" && peek().v === v;
  const expect = (v) => {
    if (!isOp(v)) throw new SyntaxError("expected " + v);
    i++;
  };
  function expr() {
    let left = term();
    while (isOp("+") || isOp("-")) {
      const op = toks[i++].v;
      const right = term();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function term() {
    let left = unary();
    while (isOp("*") || isOp("/") || isOp("%")) {
      const op = toks[i++].v;
      const right = unary();
      if (op !== "*" && right === 0) throw new RangeError("division by zero");
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  }
  function unary() {
    if (isOp("-") || isOp("+")) {
      const op = toks[i++].v;
      const v = unary();
      return op === "-" ? -v : v;
    }
    return power();
  }
  function power() {
    const base = atom();
    if (isOp("^")) {
      i++;
      return base ** unary();
    }
    return base;
  }
  function atom() {
    const t = toks[i++];
    if (t === undefined) throw new SyntaxError("unexpected end of expression");
    if (t.type === "num") return t.n;
    if (t.type === "id") {
      if (isOp("(")) {
        i++;
        if (isOp(")")) throw new SyntaxError(t.v + "() needs arguments");
        const args = [expr()];
        while (isOp(",")) {
          i++;
          args.push(expr());
        }
        expect(")");
        const f = FUNCS[t.v];
        if (!f) throw new ReferenceError("unknown function: " + t.v);
        return f(args);
      }
      if (!Object.hasOwn(vars, t.v)) throw new ReferenceError("unknown variable: " + t.v);
      return vars[t.v];
    }
    if (t.v === "(") {
      const v = expr();
      expect(")");
      return v;
    }
    throw new SyntaxError("unexpected " + t.v);
  }
  const value = expr();
  if (i < toks.length) throw new SyntaxError("unexpected " + toks[i].v);
  return value;
}
