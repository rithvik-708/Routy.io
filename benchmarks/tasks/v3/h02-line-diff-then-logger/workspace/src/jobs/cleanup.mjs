export function runCleanup(items) {
  console.log("cleanup: start");
  const done = items.filter(Boolean).length;
  console.log(`cleanup: ${done} items`);
  return done;
}
