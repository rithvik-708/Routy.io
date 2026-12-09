export const lines = [];

export const log = {
  info: (...args) => lines.push(args.join(" ")),
};
