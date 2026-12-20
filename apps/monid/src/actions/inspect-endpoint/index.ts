import { action } from "../../lib/action.js";
import { inspect } from "../../lib/service.js";

export const createAction = action(inspect);
