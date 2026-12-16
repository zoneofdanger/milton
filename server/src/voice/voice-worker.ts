// The milton-voice-worker Cloud Run entrypoint (server/dist/voice-worker.js):
// stages, purges and the reaper on the voice login, with a 900 s request
// timeout, the longest a Cloud Tasks delivery waits (dispatchDeadline).
import { refuseStartup, serveCloudRun } from "@milton/runtime/cloud-run";
import { createGeminiTranscriptionProvider } from "@milton/voice/stt/gemini-transcribe";
import { createGeminiSummarizer } from "@milton/voice/summarize/gemini-summarize";
import { loadEnvironment } from "../environment";
import { unexpectedLine } from "../error-log";
import { closeDatabasePools, validateDatabaseUrl } from "../store/database";
import { voiceWorkerConfig, WORKER_REQUEST_TIMEOUT_MS } from "./config";
import { cloudStorage } from "./gcs";
import { metadataAccessToken } from "./google";
import { cloudTasks } from "./tasks";
import { createVoiceWorkerApp } from "./worker";

let check: "environment" | "port" | "configuration" | "database_url" =
  "environment";
try {
  const env = loadEnvironment();
  check = "port";
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  check = "configuration";
  const config = voiceWorkerConfig(env);
  check = "database_url";
  validateDatabaseUrl(config.DATABASE_URL ?? "");
  check = "configuration";
  const accessToken = metadataAccessToken(fetch);
  serveCloudRun({
    fetch: createVoiceWorkerApp(config, {
      gcs: cloudStorage({ bucket: config.bucket, accessToken }),
      tasks: cloudTasks({
        queue: config.queue,
        workerUrl: config.workerUrl,
        workerSecret: config.workerSecret,
        invoker: config.invoker,
        accessToken,
      }),
      provider: createGeminiTranscriptionProvider({
        project: config.vertexProject,
        accessToken,
        timeoutMs: 600_000,
      }),
      summarizer: createGeminiSummarizer({
        project: config.vertexProject,
        accessToken,
        timeoutMs: 300_000,
      }),
    }),
    port,
    requestTimeoutMs: WORKER_REQUEST_TIMEOUT_MS,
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
