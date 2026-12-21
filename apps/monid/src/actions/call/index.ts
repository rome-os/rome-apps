import { action } from "../../lib/action.js";
import { call } from "../../lib/service.js";

export const createAction = action(call);
