export function findByName(users, userName) {
  return users.filter((u) => u.userName === userName);
}
