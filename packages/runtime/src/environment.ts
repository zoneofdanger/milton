import { readFileSync } from "node:fs";
import { config } from "@dotenvx/dotenvx";

export interface EncryptedEnvironmentOptions {
  envFileVar: string;
  unreadableCode: string;
  decryptCode: string;
  message: string;
  env?: NodeJS.ProcessEnv;
}

// The encrypted payload is a mounted secret file (Cloud Run); its private key
// is a separate platform secret.
export function loadEncryptedEnvironment({
  envFileVar,
  unreadableCode,
  decryptCode,
  message,
  env = process.env,
}: EncryptedEnvironmentOptions): NodeJS.ProcessEnv {
  const path = env[envFileVar];
  if (!path) return env; // Local development and staged rollout.
  // Each refusal's code says which step failed: the file or its decryption.
  const unavailable = (code: string) =>
    Object.assign(new Error(message), { code });
  let value: string;
  try {
    value = readFileSync(path, "utf8");
  } catch {
    throw unavailable(unreadableCode);
  }
  try {
    const resolved: Record<string, string> = {};
    for (const [key, entry] of Object.entries(env))
      if (entry !== undefined) resolved[key] = entry;
    config({
      envs: [{ type: "env", value, privateKeyName: "DOTENV_PRIVATE_KEY" }],
      processEnv: resolved,
      strict: true,
      quiet: true,
      noArmor: true,
      noNative: true,
      no1Password: true,
      noBitwarden: true,
    });
    return resolved;
  } catch {
    throw unavailable(decryptCode);
  }
}
