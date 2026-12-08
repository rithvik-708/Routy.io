# calc

`evaluate(expression, vars = {})` returns the numeric value of an arithmetic expression.

- Numbers: integers and decimals (`3`, `0.25`). Whitespace is ignored.
- Operators, from lowest to highest precedence:
  1. `+` `-` (binary, left-associative)
  2. `*` `/` `%` (left-associative)
  3. unary `-` and `+`
  4. `^` exponent, right-associative, binding tighter than unary minus: `-2^2` is -4, `2^3^2` is 512, `2^-1` is 0.5
- Parentheses group.
- Identifiers (letters, digits and underscores, not starting with a digit) are looked up in `vars`; an unknown one
  throws `ReferenceError("unknown variable: <name>")`.
- Functions: `min(a, b, ...)` and `max(a, b, ...)` take one or more arguments, `abs(x)` exactly one. An unknown
  function throws `ReferenceError("unknown function: <name>")`.
- Division or remainder by zero throws `RangeError("division by zero")`.
- Anything malformed (empty input, unbalanced parentheses, a dangling operator, two numbers in a row, an
  unexpected character, a wrong argument count) throws SyntaxError.
