import { variant } from "../variant.ts";
import { growingProbe } from "./probegrows.config.ts";

export default variant({}, { runtime: growingProbe, probeMatch: "subset" });
