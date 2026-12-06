export function oldAuth(secret) {
  return (req) => req.headers["x-secret"] === secret;
}

export function newAuth(verify) {
  return (req) => verify(req.headers.authorization);
}
