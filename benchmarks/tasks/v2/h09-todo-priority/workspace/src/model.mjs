let seq = 0;

export function createTask({ title, done = false }) {
  if (typeof title !== "string" || title.trim() === "") throw new Error("title is required");
  return { id: ++seq, title: title.trim(), done };
}
