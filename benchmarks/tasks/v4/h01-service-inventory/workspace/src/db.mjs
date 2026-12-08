// Previously read process.env.DATABASE (removed in 2.0).
export function connect() {
  return { url: process.env.DB_URL ?? "sqlite::memory:" };
}
