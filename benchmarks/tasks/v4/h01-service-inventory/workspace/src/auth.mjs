export function withAuth(fn) {
  return (req) => (req.user ? fn(req) : { status: 401 });
}
