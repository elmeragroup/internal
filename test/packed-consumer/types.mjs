import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
const internalRequire = createRequire(import.meta.resolve("@elmeragroup/internal"));
await writeFile(
  "consumer.ts",
  `import { generateApiArtifacts } from "@elmeragroup/internal";
import type { GenerateApiArtifactsOptions } from "@elmeragroup/internal/api-artifacts";
import type { ApiPart } from "@elmeragroup/internal/api-artifacts/model";
import { ProjectExtractor } from "@elmeragroup/internal/api-extractor";
import elmera from "@elmeragroup/internal/oxlint";
import antiSlop from "@elmeragroup/internal/oxlint/anti-slop";
import tests from "@elmeragroup/internal/oxlint/tests";
import {
  assertCanaryReleaseVersion,
  assertReleaseVersion,
  checkReleasePr,
  parseRecordTag,
  readManifestVersion,
  releaseCheckedCommit,
  resolveReleasePackage,
  retryRelease,
  ReleaseError,
} from "@elmeragroup/internal/release";
import type {
  PackAndVerify,
  ParsedRecordTag,
  ReleaseIntent,
  ReleasePackage,
  TestedVersions,
} from "@elmeragroup/internal/release";
void ProjectExtractor;
void elmera;
void antiSlop;
void tests;
void ReleaseError;
void assertCanaryReleaseVersion;
void assertReleaseVersion;
void readManifestVersion;
const releasePackage: ReleasePackage = resolveReleasePackage(".", ".", "canary-consumer");
const adapter: PackAndVerify = { pack: (_intent: ReleaseIntent) => new Uint8Array() };
void checkReleasePr(releasePackage);
void releaseCheckedCommit(releasePackage, adapter, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const tested: TestedVersions = { "@acme/app": "0.2.0", "@acme/app-effect": "0.3.0" };
void releaseCheckedCommit(releasePackage, adapter, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { tested });
void checkReleasePr([releasePackage, releasePackage]);
void retryRelease(releasePackage, "v0.2.0");
const parsedTag: ParsedRecordTag | undefined = parseRecordTag("@acme/app@v0.2.0");
if (parsedTag?.generation === "scoped") {
  const taggedPackage: string = parsedTag.packageName;
  void taggedPackage;
}
if (parsedTag?.channel === "canary") {
  const taggedCommit: string = parsedTag.commit;
  void taggedCommit;
}
const options: GenerateApiArtifactsOptions = {
  projectRoot: ".",
  tsconfigPath: "tsconfig.json",
  components: [],
  allowedWarningCodes: ["unsupported-type-fallback", "undocumented-dependency-prop"],
};
const result = await generateApiArtifacts(options);
const parts: readonly ApiPart[] = result.components.flatMap(component => component.parts);
void parts;
`
);
const compilerRoot = path.dirname(internalRequire.resolve("tsrs/package.json"));
execFileSync(process.execPath, [path.join(compilerRoot, "bin/tsrs"), "-p", "tsconfig.json"], {
  stdio: "inherit",
});
await writeFile(
  "model-consumer.ts",
  `import type { ApiArtifactDiagnostic, ApiPart } from "@elmeragroup/internal/api-artifacts/model";
export type BrowserModel = { part: ApiPart; diagnostic: ApiArtifactDiagnostic };
// A consumer formats any rejected warning by its file without narrowing on \`code\`,
// so every warning arm must carry a \`string\` filePath.
export const location = (diagnostic: ApiArtifactDiagnostic): string => {
  const filePath: string = diagnostic.warning.filePath;
  return \`\${diagnostic.component}: \${diagnostic.warning.code} at \${filePath}\`;
};
`
);
await writeFile(
  "tsconfig.model.json",
  JSON.stringify({
    compilerOptions: {
      strict: true,
      module: "NodeNext",
      moduleResolution: "NodeNext",
      target: "ES2022",
      lib: ["ES2022", "DOM"],
      types: [],
      skipLibCheck: false,
      noEmit: true,
    },
    files: ["model-consumer.ts"],
  })
);
execFileSync(process.execPath, [path.join(compilerRoot, "bin/tsrs"), "-p", "tsconfig.model.json"], {
  stdio: "inherit",
});
console.log("Consumer declarations passed.");
