export function sumBy(items, key) {
  return items.reduce((a, x) => a + x[key], 0);
}

export function totalDuration(jobs) {
  return sumBy(jobs, "duration");
}
