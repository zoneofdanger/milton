import { loadEncryptedEnvironment } from "@milton/runtime/environment";

export function loadEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return loadEncryptedEnvironment({
    envFileVar: "AUTH_ENCRYPTED_ENV_FILE",
    unreadableCode: "ENV_FILE_UNREADABLE",
    decryptCode: "ENV_DECRYPT_FAILED",
    message: "auth_runtime_secrets_unavailable",
    env,
  });
}
