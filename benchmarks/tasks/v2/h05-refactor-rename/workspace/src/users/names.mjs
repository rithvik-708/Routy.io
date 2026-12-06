/** Name to show for a user. */
export function getUserName(u) {
  return u.nickname || [u.first, u.last].filter(Boolean).join(" ") || "anonymous";
}
