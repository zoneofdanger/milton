/** Explicit local rehearsal. Builds with Bun; executes under Node26. No env
 * files, inherited database credentials, external requests or live operations. */
import assert from "node:assert/strict";
import { authAndMcpStages } from "./integration/auth-and-mcp";
import {
  createServerIntegrationContext,
  type ServerIntegrationContext,
} from "./integration/context";
import { lifecycleAndBillingStages } from "./integration/lifecycle-and-billing";
import { loopbackHttpStages } from "./integration/loopback-http";
import { migrationsAndRolesStages } from "./integration/migrations-and-roles";
import { replaceAndStartedFromStages } from "./integration/replace-and-started-from";
import {
  parseIntegrationCli,
  reportIntegrationFailure,
  runSelectedStages,
  selectStages,
  type IntegrationStage,
} from "../../scripts/integration-runner.mts";
import { testAccountAndE2eStages } from "./integration/test-account-and-e2e";
import { voiceStages } from "./integration/voice";

const [
  nativeSignupSignin,
  appCallbackAdmission,
  mcpRefusalReceiptLock,
  mcpReplaceAndForgetRace,
  mcpReadonlyGrant,
] = authAndMcpStages;
const [voiceApiRealRoles, voiceDeletionPurge] = voiceStages;

const STAGES: readonly IntegrationStage<ServerIntegrationContext>[] = [
  ...migrationsAndRolesStages,
  nativeSignupSignin!,
  appCallbackAdmission!,
  mcpRefusalReceiptLock!,
  mcpReplaceAndForgetRace!,
  ...replaceAndStartedFromStages,
  mcpReadonlyGrant!,
  voiceApiRealRoles!,
  ...lifecycleAndBillingStages,
  voiceDeletionPurge!,
  ...testAccountAndE2eStages,
  ...loopbackHttpStages,
];

const EXPECTED_STAGE_COUNT = 53;
assert.equal(
  STAGES.length,
  EXPECTED_STAGE_COUNT,
  `expected ${EXPECTED_STAGE_COUNT} server integration stages`,
);

let cli;
try {
  cli = parseIntegrationCli(process.argv.slice(2));
} catch (error) {
  console.error(
    "FAIL product integration CLI:",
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
    `FAIL product integration: --filter ${JSON.stringify(cli.filter)} matched 0 stages (run with --list to see available stages)`,
  );
  process.exit(1);
}

let stage = "setup";
let ctx: ServerIntegrationContext | undefined;
try {
  ctx = await createServerIntegrationContext();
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
      `expected ${EXPECTED_STAGE_COUNT} product integration groups to run`,
    );
    console.log(
      `PASS ${ran} product integration groups (Node26/PostgreSQL18 TLS, no external network)`,
    );
  } else {
    console.log(
      `PASS ${ran}/${STAGES.length} filtered product integration groups (Node26/PostgreSQL18 TLS, no external network)`,
    );
  }
} catch (error) {
  reportIntegrationFailure("product integration", stage, error);
  process.exitCode = 1;
} finally {
  if (ctx) await ctx.dispose();
}
