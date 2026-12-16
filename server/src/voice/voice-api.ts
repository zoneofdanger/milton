// The milton-voice Cloud Run entrypoint (server/dist/voice-api.js): the voice
// API on its own login (milton_voice_runtime), with its 60 s request timeout,
// strictly above the 30 s statement timeout that login carries.
import { refuseStartup, serveCloudRun } from "@milton/runtime/cloud-run";
import { createCloudKmsClient } from "@milton/voice/crypto/byok";
import { loadEnvironment } from "../environment";
import { unexpectedLine } from "../error-log";
import { closeDatabasePools, validateDatabaseUrl } from "../store/database";
import { createVoiceApp } from "./api";
import { voiceApiConfig } from "./config";
import { cloudStorage } from "./gcs";
import { metadataAccessToken } from "./google";
import { cloudTasks } from "./tasks";

let check: "environment" | "port" | "configuration" | "database_url" =
  "environment";
try {
  const env = loadEnvironment();
  check = "port";
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  check = "configuration";
  const config = voiceApiConfig(env);
  check = "database_url";
  validateDatabaseUrl(config.DATABASE_URL ?? "");
  check = "configuration";
  const accessToken = metadataAccessToken(fetch);
  serveCloudRun({
    fetch: createVoiceApp(config, {
      gcs: cloudStorage({ bucket: config.bucket, accessToken }),
      tasks: cloudTasks({
        queue: config.queue,
        workerUrl: config.workerUrl,
        workerSecret: config.workerSecret,
        invoker: config.invoker,
        accessToken,
      }),
      ...(config.kmsKey
        ? { kms: createCloudKmsClient({ keyName: config.kmsKey, accessToken }) }
        : {}),
    }),
    port,
    requestTimeoutMs: 60_000,
    refusalTimeoutMs: 2_000,
    formatListenError: (error) => unexpectedLine("startup", error, "listen"),
    onListeningError: (error, refuse) => {
      void refuse(unexpectedLine("listener", error));
    },
    onClose: () => closeDatabasePools(),
  });
} catch (error) {
  await refuseStartup({
    line: unexpectedLine("startup", error, check),
    timeoutMs: 2_000,
  });
}
