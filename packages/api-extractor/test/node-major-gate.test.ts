import * as Schema from "effect/Schema";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { issue14TimingCommand } from "../scripts/conformance/contract.ts";
import {
  assertBaselineNodeMajor,
  assertNodeMajor,
  issue02TimingCommand,
  requiredNodeMajor,
} from "../scripts/files.ts";
import { readTimingReport } from "../scripts/fixture-evidence.ts";
import { assertTimingReportInvariants, Issue14TimingReportSchema } from "../scripts/timing/issue14.ts";

const issue14ReportPath = resolve(import.meta.dirname, "fixtures/timing-conformance.json");
const issue02BaselinePath = resolve(import.meta.dirname, "fixtures/timing-boundary.json");

describe("Node-major timing gate", () => {
  it("accepts any Node 26 patch and rejects other majors", () => {
    expect(requiredNodeMajor).toBe(26);
    expect(() => assertNodeMajor("26.15.1")).not.toThrow();
    expect(() => assertNodeMajor("26.16.0")).not.toThrow();
    expect(() => assertNodeMajor("24.13.0")).toThrow(/Node 26\.x/u);
    expect(() => assertNodeMajor("27.0.0")).toThrow(/Node 26\.x/u);
  });

  it("holds the immutable Issue 02 baseline to the Node major that recorded it", () => {
    // The committed baseline is the oracle: it was recorded on Node 24 and no command rewrites it.
    const recorded = readTimingReport(issue02BaselinePath).runtime.node;
    expect(recorded).toBe("24.13.0");
    expect(() => assertBaselineNodeMajor(recorded)).not.toThrow();
    expect(() => assertNodeMajor(recorded)).toThrow(/Node 26\.x/u);
    expect(() => assertBaselineNodeMajor("26.15.1")).toThrow(/recorded on Node 24\.x/u);
  });

  it("keeps timing command identity free of fnm and any Node version", () => {
    expect(issue02TimingCommand).toBe("node scripts/timing.ts --plan issue02 --check");
    expect(issue14TimingCommand).toBe("node scripts/timing.ts --plan issue14 --check");
    expect(issue02TimingCommand).not.toMatch(/fnm|\d+\.\d+/u);
    expect(issue14TimingCommand).not.toMatch(/fnm|\d+\.\d+/u);
  });

  it("keeps Issue 14 timing invariants passing under another Node 26 patch", () => {
    const report = Schema.decodeUnknownSync(Issue14TimingReportSchema)(
      JSON.parse(readFileSync(issue14ReportPath, "utf8"))
    );
    expect(report.command).toBe(issue14TimingCommand);
    const simulated = structuredClone(report);
    Reflect.set(simulated.runtime, "node", "26.16.0");
    expect(() => assertTimingReportInvariants(simulated)).not.toThrow();
    expect(simulated.runtime.node).toBe("26.16.0");

    const wrongMajor = structuredClone(report);
    Reflect.set(wrongMajor.runtime, "node", "24.13.0");
    expect(() => assertTimingReportInvariants(wrongMajor)).toThrow(/Node 26\.x/u);
  });
});
