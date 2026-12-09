const level = process.env.LOG_LEVEL ?? "info";

export function log(message) {
  if (level !== "silent") console.log(message);
}
