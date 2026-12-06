/** Name to show for a user. */
export function displayName(u) {
  return u.nickname || [u.first, u.last].filter(Boolean).join(" ") || "anonymous";
}

/** @deprecated Use displayName. */
export function getUserName(u) {
  return displayName(u);
}
