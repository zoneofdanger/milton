// Envelope encryption for a person's own speech-to-text key
// (voice_byok_keys). Each key gets a fresh random 256-bit data key; the
// provider key is sealed with AES-256-GCM under a fresh 96-bit nonce, and the
// data key is wrapped by Cloud KMS. Both layers bind the same additional
// authenticated data, (user_id, provider, key_version), so a row copied to
// another account, provider or version fails to open. The API service holds
// only KMS encrypt and the worker only decrypt (IAM, docs/voice.md); the KMS
// client is injected, with a REST adapter for Cloud KMS below.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PROVIDER_ID_PATTERN } from "../types.ts";

/** Wraps and unwraps data keys, binding aad (Cloud KMS, or a test double). */
export interface KmsClient {
  encrypt(plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  decrypt(ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
}

export interface KeyBinding {
  userId: string;
  provider: string;
  keyVersion: number;
}

/** The stored columns of voice_byok_keys. ciphertext ends with the 16-byte
 * GCM tag. */
export interface SealedKey {
  wrappedDek: Uint8Array;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  last4: string;
}

export type ByokErrorCode = "invalid_key" | "invalid_binding" | "open_failed";

export class ByokError extends Error {
  readonly code: ByokErrorCode;
  constructor(code: ByokErrorCode) {
    super(`byok_${code}`);
    this.name = "ByokError";
    this.code = code;
  }
}

const TAG_BYTES = 16;
const NONCE_BYTES = 12;
const DEK_BYTES = 32;

/** The additional authenticated data: a fixed label and the three binding
 * fields, NUL-separated (none of them can hold a NUL). */
export function bindingAad({
  userId,
  provider,
  keyVersion,
}: KeyBinding): Uint8Array {
  if (
    !userId ||
    userId.includes("\u0000") ||
    !PROVIDER_ID_PATTERN.test(provider) ||
    !Number.isInteger(keyVersion) ||
    keyVersion < 1
  )
    throw new ByokError("invalid_binding");
  return new TextEncoder().encode(
    `milton-voice-byok-v1\u0000${userId}\u0000${provider}\u0000${keyVersion}`,
  );
}

/** The last 4 characters, the only part of a key ever shown or stored in the
 * clear. Keys shorter than 12 characters are refused, so these 4 are at most
 * a third of one. */
export function maskLast4(apiKey: string): string {
  checkKey(apiKey);
  return apiKey.slice(-4);
}

function checkKey(apiKey: string) {
  if (
    typeof apiKey !== "string" ||
    apiKey.length < 12 ||
    apiKey.length > 4096 ||
    !/^[\x21-\x7e]+$/.test(apiKey)
  )
    throw new ByokError("invalid_key");
}

export async function sealKey(
  kms: KmsClient,
  binding: KeyBinding,
  apiKey: string,
): Promise<SealedKey> {
  checkKey(apiKey);
  const aad = bindingAad(binding);
  const dek = randomBytes(DEK_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  try {
    const cipher = createCipheriv("aes-256-gcm", dek, nonce, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(apiKey, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const wrappedDek = await kms.encrypt(dek, aad);
    return { wrappedDek, ciphertext, nonce, last4: apiKey.slice(-4) };
  } finally {
    dek.fill(0);
  }
}

/** Opens a stored key; any mismatch of binding, tag or wrapped key is one
 * error, open_failed, with no detail. */
export async function openKey(
  kms: KmsClient,
  binding: KeyBinding,
  sealed: Pick<SealedKey, "wrappedDek" | "ciphertext" | "nonce">,
): Promise<string> {
  const aad = bindingAad(binding);
  if (
    sealed.nonce.length !== NONCE_BYTES ||
    sealed.ciphertext.length <= TAG_BYTES
  )
    throw new ByokError("open_failed");
  let dek: Uint8Array | undefined;
  try {
    dek = await kms.decrypt(sealed.wrappedDek, aad);
    if (dek.length !== DEK_BYTES) throw new ByokError("open_failed");
    const body = sealed.ciphertext.subarray(0, -TAG_BYTES);
    const tag = sealed.ciphertext.subarray(-TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", dek, sealed.nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    throw new ByokError("open_failed");
  } finally {
    dek?.fill(0);
  }
}

/** Cloud KMS over REST (cryptoKeys.encrypt and cryptoKeys.decrypt on
 * cloudkms.googleapis.com/v1), with an injected access token and fetch. */
export function createCloudKmsClient(options: {
  /** projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k> */
  keyName: string;
  accessToken: () => Promise<string>;
  fetch?: typeof fetch;
  /** Per-call deadline (default 15 s), so a stalled KMS cannot hold a
   * request or a task's lease. */
  timeoutMs?: number;
}): KmsClient {
  if (
    !/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/.test(
      options.keyName,
    )
  )
    throw new Error("invalid Cloud KMS key name");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const call = async (
    verb: "encrypt" | "decrypt",
    body: Record<string, string>,
  ) => {
    const response = await doFetch(
      `https://cloudkms.googleapis.com/v1/${options.keyName}:${verb}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await options.accessToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    // The status alone: no response body reaches an error or a log.
    if (!response.ok) throw new Error(`cloud_kms_${verb}_${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const bytes = (value: unknown) => {
    if (typeof value !== "string") throw new Error("cloud_kms_malformed");
    return new Uint8Array(Buffer.from(value, "base64"));
  };
  return {
    async encrypt(plaintext, aad) {
      const r = await call("encrypt", {
        plaintext: b64(plaintext),
        additionalAuthenticatedData: b64(aad),
      });
      return bytes(r.ciphertext);
    },
    async decrypt(ciphertext, aad) {
      const r = await call("decrypt", {
        ciphertext: b64(ciphertext),
        additionalAuthenticatedData: b64(aad),
      });
      return bytes(r.plaintext);
    },
  };
}
