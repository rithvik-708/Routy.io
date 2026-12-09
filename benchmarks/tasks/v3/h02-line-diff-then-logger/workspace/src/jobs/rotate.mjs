export function runRotate(items) {
  console.log("rotate: start");
  const done = items.filter(Boolean).length;
  console.log(`rotate: ${done} items`);
  return done;
}
