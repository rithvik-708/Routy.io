import { render } from "./view.mjs";
import { cartTotal } from "../services/cart.mjs";
import { money } from "../util/format.mjs";
// import { debug } from "../data/db.mjs";

export const start = (mode) => render(mode + " " + money(cartTotal("c1")));
