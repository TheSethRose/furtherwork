import {
  createHash,
  randomBytes,
  type ScryptOptions,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { AccessError } from "./errors";

const PARAMS: ScryptOptions = { N: 16384, r: 8, p: 1 };
const PREFIX = `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$`;
const SALT_BYTES = 16;
const KEY_BYTES = 64;

const encode = (salt: Buffer, key: Buffer) =>
  `${PREFIX}${salt.toString("base64url")}$${key.toString("base64url")}`;

/** Verifying against this costs the same as a real hash and never matches. */
export const DUMMY_PASSWORD_HASH = encode(
  Buffer.alloc(SALT_BYTES),
  Buffer.alloc(KEY_BYTES),
);

const hasValidLength = (password: string) =>
  password.length >= 12 && password.length <= 128;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, PARAMS, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/** Returns `scrypt$N$r$p$salt$key`. */
export async function hashPassword(password: string): Promise<string> {
  if (!hasValidLength(password)) throw new AccessError("invalid_password");
  const salt = randomBytes(SALT_BYTES);
  return encode(salt, await deriveKey(password, salt));
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  if (!hasValidLength(password) || !stored.startsWith(PREFIX)) return false;
  const [salt = "", key = ""] = stored.slice(PREFIX.length).split("$");
  const expected = Buffer.from(key, "base64url");
  if (expected.length !== KEY_BYTES) return false;
  const actual = await deriveKey(password, Buffer.from(salt, "base64url"));
  return timingSafeEqual(actual, expected);
}

/** SHA-256 is enough here because tokens hold 256 random bits. */
export function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateOpaqueToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashOpaqueToken(token) };
}
