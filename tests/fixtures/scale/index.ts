import { genericFixture } from "./generic";
import { kretzFixture } from "./kretz";
import { morettiFixture } from "./moretti";
import { systelFixture } from "./systel";
import type { ScaleFixture } from "./types";

export const SCALE_FIXTURES: ScaleFixture[] = [systelFixture, kretzFixture, morettiFixture, genericFixture];
export * from "./types";
