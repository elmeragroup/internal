import { join } from "node:path";

import { compilerIdentity } from "../compiler.ts";
import {
  assertBaselineNodeMajor,
  assertNodeMajor,
  issue02TimingCommand,
  knownIssue02TimingCommands,
} from "../files.ts";
import { pinnedTypeScript7Compiler, previousTypeScript7Compiler } from "../fixture-contracts.ts";
import {
  assertBytesReceivedBudget,
  assertFetchedToMaterializedRatioBudget,
  assertFetchedToMaterializedRatioEvidence,
  assertFixtureOracle,
  assertReactDivergenceEvidence,
  assertRequestCountBudget,
  assertSupplementalFixture,
  assertTimingObservation,
  fetchedToMaterializedRatio,
  fixtureDirectory,
  fixtureInputPath,
  isWithinIpcBudget,
  readTimingReport,
} from "../fixture-evidence.ts";
import type { TimingReport } from "../fixture-evidence.ts";
import {
  boundarySupplementalFixtures,
  boundaryTimingBudget,
  boundaryTimingFixtures,
} from "../fixture-plans.ts";
import { boundaryStatuses, timedExtraction } from "./shared.ts";

const reportPath = join(fixtureDirectory, "timing-boundary.json");
const tsconfigPath = join(fixtureDirectory, "timing-boundary-tsconfig.json");
const expectedFixtureOrder = boundaryTimingFixtures.map((fixture) => fixture.fixture);

const stopConditionEvidence = {
  backendLeakage:
    "check-boundary.ts scans package source and declarations; unstable TypeScript imports are limited to src/backend/ts7/**",
  durableContractLeakage:
    "package-owned backend contracts, parser, model, warnings, errors, provenance, and ProjectExtractor expose no compiler objects",
  unacceptableIpcGrowth:
    "all four sequential boundary fixtures must keep requestCount and bytesReceived within their catalog ceilings; roundTripMs is recorded as an observation only",
} as const;

async function verifySupplementalFixtures(): Promise<void> {
  for (const definition of boundarySupplementalFixtures) {
    const extraction = await timedExtraction(tsconfigPath, fixtureInputPath(definition));
    assertSupplementalFixture(definition, extraction.result);
  }
}

async function collectSamples(): Promise<TimingReport["samples"]> {
  // This function measures the live budget decision. The checked-in report is
  // intentionally a separate, immutable baseline consumed by Issue 14.
  const result: Array<TimingReport["samples"][number]> = [];
  for (const definition of boundaryTimingFixtures) {
    const extraction = await timedExtraction(tsconfigPath, fixtureInputPath(definition));
    assertFixtureOracle(definition, extraction.result);
    result.push({
      fixture: definition.fixture,
      enabled: extraction.timing.enabled,
      totals: extraction.timing.totals,
      fetchedToMaterializedRatio: fetchedToMaterializedRatio(extraction.timing.totals),
      budget: boundaryTimingBudget(definition),
    });
  }
  await verifySupplementalFixtures();
  return result;
}

function reportFrom(samples: TimingReport["samples"]): TimingReport {
  for (const sample of samples) assertFetchedToMaterializedRatioEvidence(sample);
  const { backendLeakage: backend, durableContractLeakage: durable } = boundaryStatuses();
  const ipcStatus = samples.every(isWithinIpcBudget) ? "not-triggered" : "triggered";
  return {
    issue: "02-prove-compiler-boundary",
    command: issue02TimingCommand,
    runtime: {
      node: process.versions.node,
      compiler: compilerIdentity().compiler,
    },
    samples,
    stopConditions: {
      backendLeakage: { status: backend, evidence: stopConditionEvidence.backendLeakage },
      durableContractLeakage: { status: durable, evidence: stopConditionEvidence.durableContractLeakage },
      unacceptableIpcGrowth: {
        status: ipcStatus,
        evidence: stopConditionEvidence.unacceptableIpcGrowth,
      },
    },
    decision: backend === "clear" && durable === "clear" && ipcStatus === "not-triggered" ? "go" : "no-go",
  };
}

function checkLiveSamples(measured: TimingReport): void {
  for (const sample of measured.samples) {
    // Only the fresh measurement is a live budget decision. Issue 14 consumes
    // the same measurement as its exact semantic-counter contract.
    assertFetchedToMaterializedRatioBudget(sample);
    assertRequestCountBudget(sample);
    assertBytesReceivedBudget(sample);
    assertTimingObservation(sample);
  }
}

function checkStoredReport(stored: TimingReport, measured: TimingReport): void {
  assertReactDivergenceEvidence();
  checkLiveSamples(measured);
  if (measured.command !== issue02TimingCommand) {
    throw new Error("The live Issue 02 timing command identity is stale.");
  }
  if (!knownIssue02TimingCommands.includes(stored.command)) {
    throw new Error("The stored Issue 02 timing command identity is unrecognized: " + stored.command);
  }
  // The stored baseline keeps the Node major and compiler that recorded it; the live run uses the
  // required major and the pinned compiler.
  assertBaselineNodeMajor(stored.runtime.node);
  assertNodeMajor(measured.runtime.node);
  if (stored.runtime.compiler !== previousTypeScript7Compiler) {
    throw new Error("The timing report compiler pin is stale: " + stored.runtime.compiler);
  }
  if (measured.runtime.compiler !== pinnedTypeScript7Compiler) {
    throw new Error("The live timing compiler is not the pinned compiler: " + measured.runtime.compiler);
  }
  if (stored.decision !== measured.decision) {
    throw new Error("The timing report decision is stale: " + stored.decision + " != " + measured.decision);
  }
  const storedFixtures = stored.samples.map((sample) => sample.fixture);
  if (JSON.stringify(storedFixtures) !== JSON.stringify(expectedFixtureOrder)) {
    throw new Error("The checked-in Issue 02 timing report has the wrong fixture order.");
  }
  if (
    stored.stopConditions.backendLeakage.status !== measured.stopConditions.backendLeakage.status ||
    stored.stopConditions.durableContractLeakage.status !==
      measured.stopConditions.durableContractLeakage.status ||
    stored.stopConditions.unacceptableIpcGrowth.status !==
      measured.stopConditions.unacceptableIpcGrowth.status
  ) {
    throw new Error("The checked-in Issue 02 timing stop-condition statuses are stale.");
  }
  // The stored IPC status is the decision recorded when the pre-optimization
  // baseline was written; today's ceilings are enforced on the live samples
  // above, never recomputed against these historical totals.
  const expectedStoredDecision =
    stored.stopConditions.backendLeakage.status === "clear" &&
    stored.stopConditions.durableContractLeakage.status === "clear" &&
    stored.stopConditions.unacceptableIpcGrowth.status === "not-triggered"
      ? "go"
      : "no-go";
  if (stored.decision !== expectedStoredDecision) {
    throw new Error("The checked-in Issue 02 timing decision does not match its stop conditions.");
  }
  const measuredByFixture = new Map(measured.samples.map((sample) => [sample.fixture, sample]));
  for (const sample of stored.samples) {
    // Issue 02's checked-in samples are an immutable pre-optimization
    // baseline. Validate their recorded ratio and budget metadata, but do not
    // enforce today's live ceilings against those historical totals.
    assertFetchedToMaterializedRatioEvidence(sample);
    const measuredSample = measuredByFixture.get(sample.fixture);
    if (
      measuredSample === undefined ||
      sample.budget.maxFetchedToMaterializedRatio !== measuredSample.budget.maxFetchedToMaterializedRatio ||
      sample.budget.maxRequestCount !== measuredSample.budget.maxRequestCount ||
      sample.budget.maxBytesReceived !== measuredSample.budget.maxBytesReceived ||
      sample.budget.bytesReceivedPathLengthHeadroom !== measuredSample.budget.bytesReceivedPathLengthHeadroom
    ) {
      throw new Error(`The Issue 02 timing budget is stale for ${sample.fixture}.`);
    }
    assertTimingObservation(sample);
  }
}

/**
 * Measure the live Issue 02 report and compare it with the stored evidence.
 *
 * `test/fixtures/timing-boundary.json` is the immutable pre-optimization
 * baseline that later plans measure against, so this plan has no write mode.
 */
export async function runIssue02Timing(): Promise<void> {
  const measured = reportFrom(await collectSamples());
  const stored = readTimingReport(reportPath);
  checkStoredReport(stored, measured);
  console.log(
    JSON.stringify(
      {
        decision: measured.decision,
        samples: measured.samples.map((sample) => ({
          fixture: sample.fixture,
          requestCount: sample.totals.requestCount,
          roundTripMs: sample.totals.roundTripMs,
          bytesSent: sample.totals.bytesSent,
          bytesReceived: sample.totals.bytesReceived,
          fetchedToMaterializedRatio: sample.fetchedToMaterializedRatio,
          maxFetchedToMaterializedRatio: sample.budget.maxFetchedToMaterializedRatio,
          maxRequestCount: sample.budget.maxRequestCount,
          maxBytesReceived: sample.budget.maxBytesReceived,
        })),
      },
      null,
      2
    )
  );
}
