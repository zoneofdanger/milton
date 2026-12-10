import assert from "node:assert/strict";
import { accountAndSocialStages } from "./integration/account-and-social.ts";
import {
  createAuthIntegrationContext,
  type AuthIntegrationContext,
} from "./integration/context.ts";
import { limitsAndRuntimeStages } from "./integration/limits-and-runtime.ts";
import { migrationAndProvisioningStages } from "./integration/migrations-and-provisioning.ts";
import { oauthCoreStages } from "./integration/oauth-core.ts";
import { oauthMultiGrantStages } from "./integration/oauth-multi-grant.ts";
import { racesAndMailStages } from "./integration/races-and-mail.ts";
import {
  parseIntegrationCli,
  reportIntegrationFailure,
  runSelectedStages,
  selectStages,
  type IntegrationStage,
} from "../../../scripts/integration-runner.mts";

const [
  rateAndPrivs,
  serverSideBuckets,
  httpsMounting,
  standaloneBundle,
  roleDenials,
] = limitsAndRuntimeStages;

const STAGES: readonly IntegrationStage<AuthIntegrationContext>[] = [
  ...migrationAndProvisioningStages,
  ...accountAndSocialStages,
  ...oauthCoreStages,
  ...oauthMultiGrantStages,
  rateAndPrivs!,
  serverSideBuckets!,
  httpsMounting!,
  standaloneBundle!,
  ...racesAndMailStages,
  roleDenials!,
];

const EXPECTED_STAGE_COUNT = 32;
assert.equal(
  STAGES.length,
  EXPECTED_STAGE_COUNT,
  `expected ${EXPECTED_STAGE_COUNT} auth integration stages`,
);

let cli;
try {
  cli = parseIntegrationCli(process.argv.slice(2));
} catch (error) {
  console.error(
    "FAIL auth integration CLI:",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
}

if (cli.list) {
  for (const stage of STAGES) console.log(stage.name);
  process.exit(0);
}

const selected = selectStages(STAGES, cli.filter);
if (selected.length === 0) {
  console.error(
    `FAIL auth integration: --filter ${JSON.stringify(cli.filter)} matched 0 stages (run with --list to see available stages)`,
  );
  process.exit(1);
}

let stage = "setup";
let ctx: AuthIntegrationContext | undefined;
try {
  ctx = await createAuthIntegrationContext(new URL("./", import.meta.url));
  const ran = await runSelectedStages({
    stages: STAGES,
    selected,
    ctx,
    onStageStart: (name) => {
      stage = name;
    },
  });
  if (cli.filter === undefined) {
    assert.equal(
      ran,
      EXPECTED_STAGE_COUNT,
      `expected ${EXPECTED_STAGE_COUNT} auth integration groups to run`,
    );
  }
  console.log(
    `PASS ${ran}/${STAGES.length} product integration groups (Node ${process.versions.node}, real disposable PostgreSQL; mail/admission mocked only)`,
  );
} catch (error) {
  reportIntegrationFailure("product_integration", stage, error);
  process.exitCode = 1;
} finally {
  if (ctx) await ctx.dispose();
}
