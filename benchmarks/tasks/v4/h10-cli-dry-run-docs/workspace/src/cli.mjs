export function run(argv, fs) {
  const [src, dest] = argv.filter((a) => !a.startsWith("--"));
  const verbose = argv.includes("--verbose");
  const actions = [`copy ${src} -> ${dest}`];
  fs.copy(src, dest);
  if (verbose) actions.push("done");
  return actions;
}
