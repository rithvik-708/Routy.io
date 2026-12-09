export function toCsv(users) {
  return ["id,username", ...users.map((u) => `${u.id},${u.username}`)].join("\n");
}
