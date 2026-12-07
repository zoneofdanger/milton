import { loadEncryptedEnvironment } from "@milton/runtime/environment";

// The encrypted payload is a mounted secret file (Cloud Run); its private key
// is a separate platform secret.
export function loadEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return loadEncryptedEnvironment({
    envFileVar: "MILTON_ENCRYPTED_ENV_FILE",
    unreadableCode: "env_file_unreadable",
    decryptCode: "env_decrypt_failed",
    message: "Milton runtime secrets are unavailable.",
    env,
  });
}
