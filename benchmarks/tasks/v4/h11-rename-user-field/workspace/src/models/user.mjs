export function createUser({ id, userName }) {
  if (!userName) throw new Error("userName is required");
  return { id, userName };
}
