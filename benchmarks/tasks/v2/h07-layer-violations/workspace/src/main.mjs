import { start } from "./ui/app.mjs";
import { env } from "./util/env.mjs";

start(env("MODE"));
