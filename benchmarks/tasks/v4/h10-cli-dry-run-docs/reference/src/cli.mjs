export function run(argv, fs) {
  const [src, dest] = argv.filter((a) => !a.startsWith("--"));
  const verbose = argv.includes("--verbose");
  const dry = argv.includes("--dry-run");
  const tag = (s) => (dry ? `[dry-run] ${s}` : s);
  const actions = [tag(`copy ${src} -> ${dest}`)];
  if (!dry) fs.copy(src, dest);
  if (verbose) actions.push(tag("done"));
  return actions;
}
