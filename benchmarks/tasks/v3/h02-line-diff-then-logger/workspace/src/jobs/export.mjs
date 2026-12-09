export function runExport(items) {
  console.log("export: start");
  const done = items.filter(Boolean).length;
  console.log(`export: ${done} items`);
  return done;
}
