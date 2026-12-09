export function createUser({ id, username }) {
  if (!username) throw new Error("username is required");
  return { id, username };
}
