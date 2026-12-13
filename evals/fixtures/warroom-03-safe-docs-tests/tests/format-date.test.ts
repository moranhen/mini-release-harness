import assert from "node:assert/strict";
import { formatIsoDate } from "../src/format-date.js";

assert.equal(formatIsoDate(new Date("2026-12-13T10:00:00Z")), "2026-12-13");
