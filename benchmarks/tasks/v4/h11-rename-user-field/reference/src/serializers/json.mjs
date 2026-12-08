export function toJson(user) {
  return JSON.stringify({ id: user.id, username: user.username });
}
