export function runSync(items) {
  console.log("sync: start");
  const done = items.filter(Boolean).length;
  console.log(`sync: ${done} items`);
  return done;
}
