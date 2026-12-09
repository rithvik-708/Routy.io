export function findByName(users, username) {
  return users.filter((u) => u.username === username);
}
