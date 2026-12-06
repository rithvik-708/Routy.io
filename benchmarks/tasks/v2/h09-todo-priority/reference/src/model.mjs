let seq = 0;
const PRIORITIES = ["low", "normal", "high"];

export function createTask({ title, done = false, priority = "normal" }) {
  if (typeof title !== "string" || title.trim() === "") throw new Error("title is required");
  if (!PRIORITIES.includes(priority)) throw new Error("invalid priority: " + priority);
  return { id: ++seq, title: title.trim(), done, priority };
}
