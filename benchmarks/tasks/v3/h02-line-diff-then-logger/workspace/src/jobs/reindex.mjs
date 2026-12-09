export function runReindex(items) {
  console.log("reindex: start");
  const done = items.filter(Boolean).length;
  console.log(`reindex: ${done} items`);
  return done;
}
