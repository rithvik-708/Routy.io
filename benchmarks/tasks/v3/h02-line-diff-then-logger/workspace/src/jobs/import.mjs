export function runImport(items) {
  console.log("import: start");
  const done = items.filter(Boolean).length;
  console.log(`import: ${done} items`);
  return done;
}
