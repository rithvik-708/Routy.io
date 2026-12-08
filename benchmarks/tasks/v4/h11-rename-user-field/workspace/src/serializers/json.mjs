export function toJson(user) {
  return JSON.stringify({ id: user.id, userName: user.userName });
}
