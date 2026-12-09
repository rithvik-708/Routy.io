// depth: 1
import * as m0 from "./routes/home.mjs";
import * as m1 from "./routes/admin.mjs";
import * as m2 from "./config.mjs";

export const appName = "src/app.mjs";
export const appDeps = [m0, m1, m2].length;
