export function toCsv(users) {
  return ["id,userName", ...users.map((u) => `${u.id},${u.userName}`)].join("\n");
}
