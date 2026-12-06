import { createTask } from "./model.mjs";
import { fromLine, toLine } from "./serialize.mjs";

export function load(text) {
  return text.split("\n").filter(Boolean).map((l) => createTask(fromLine(l)));
}

export function dump(tasks) {
  return tasks.map(toLine).join("\n") + "\n";
}
