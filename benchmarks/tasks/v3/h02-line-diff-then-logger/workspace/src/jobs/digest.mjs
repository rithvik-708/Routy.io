export function runDigest(items) {
  console.log("digest: start");
  const done = items.filter(Boolean).length;
  console.log(`digest: ${done} items`);
  return done;
}
