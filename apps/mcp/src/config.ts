import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type FetchLike,
  FurtherworkClient,
  FurtherworkClientError,
  type FurtherworkClientOptions,
} from "@furtherwork/client";
import { type Id, idSchema } from "@furtherwork/contracts";
import { z } from "zod";

/**
 * 14.02 and 14.09: named server profiles, kept in the owner's own files.
 *
 * One process is bound to one profile for its whole life. When more than one
 * profile exists, the owner must say which; nothing here guesses.
 */

export type Env = Record<string, string | undefined>;

export type ConfigErrorCode =
  | "config_not_found"
  | "config_invalid"
  | "config_permissions"
  | "profile_required"
  | "profile_not_found"
  | "credential_missing"
  | "credential_invalid"
  | "credential_permissions";

/** Messages name files, profiles, and variables. They never quote contents. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
  constructor(
    readonly code: ConfigErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const profileNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "Invalid profile name");

const isAllowedBaseUrl = (baseUrl: string): boolean => {
  try {
    new FurtherworkClient({ baseUrl });
    return true;
  } catch {
    return false;
  }
};

const profileSchema = z.strictObject({
  baseUrl: z
    .string()
    .refine(
      isAllowedBaseUrl,
      "Use an https origin, or http on a loopback host, with no path",
    ),
  tokenEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use an environment variable name")
    .optional(),
  tokenFile: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
  agentModel: z.string().regex(/\S/).max(300).optional(),
  projectId: idSchema.optional(),
});
export type ServerProfile = z.infer<typeof profileSchema>;

const profileConfigSchema = z
  .strictObject({
    defaultProfile: profileNameSchema.optional(),
    profiles: z.record(profileNameSchema, profileSchema),
  })
  .refine(({ profiles }) => Object.keys(profiles).length > 0, {
    path: ["profiles"],
    message: "Add at least one profile",
  })
  .refine(
    ({ defaultProfile, profiles }) =>
      defaultProfile === undefined || Object.hasOwn(profiles, defaultProfile),
    { path: ["defaultProfile"], message: "Must name one of the profiles" },
  );

export interface ProfileConfig {
  path: string;
  defaultProfile?: string;
  profiles: Record<string, ServerProfile>;
}

export interface ResolvedProfile {
  name: string;
  baseUrl: string;
  token?: string;
  agentModel?: string;
  projectId?: Id;
}

const REDACTED = "[redacted]";
const TOKEN_PATTERNS = [
  /fw_ag_[A-Za-z0-9_-]+/g,
  /(?<=\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
];

function redactText(text: string, secrets: readonly string[]): string {
  let safe = text;
  for (const secret of secrets) safe = safe.replaceAll(secret, REDACTED);
  for (const pattern of TOKEN_PATTERNS) safe = safe.replace(pattern, REDACTED);
  return safe;
}

/**
 * Removes the given secrets, and anything shaped like an agent token, from
 * every string inside a JSON value.
 */
export function redactSecrets<Value>(
  value: Value,
  secrets: readonly (string | undefined)[] = [],
): Value {
  const known = secrets
    .filter((secret) => secret !== undefined && secret !== "")
    .map(String)
    .sort((a, b) => b.length - a.length);
  const visit = (each: unknown): unknown => {
    if (typeof each === "string") return redactText(each, known);
    if (Array.isArray(each)) return each.map(visit);
    if (typeof each !== "object" || each === null) return each;
    return Object.fromEntries(
      Object.entries(each).map(([key, inner]) => [
        redactText(key, known),
        visit(inner),
      ]),
    );
  };
  return visit(value) as Value;
}

const expandHome = (path: string): string =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

export function profileConfigPath(env: Env = process.env): string {
  const configured = env.FURTHERWORK_PROFILES_PATH?.trim();
  return configured
    ? resolve(expandHome(configured))
    : join(homedir(), ".config", "furtherwork", "profiles.json");
}

/** POSIX only: Windows reports modes that do not describe its access lists. */
async function isOwnerOnly(path: string): Promise<boolean> {
  if (process.platform === "win32") return true;
  return ((await stat(path)).mode & 0o077) === 0;
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export async function loadProfileConfig(
  options: { path?: string | undefined; env?: Env } = {},
): Promise<ProfileConfig> {
  const path = options.path
    ? resolve(expandHome(options.path))
    : profileConfigPath(options.env);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw isMissing(error)
      ? new ConfigError("config_not_found", `No profile file at ${path}`)
      : new ConfigError("config_invalid", `Could not read ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file, which may hold a token.
    throw new ConfigError("config_invalid", `${path} is not valid JSON`);
  }
  const parsed = profileConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(
      "config_invalid",
      redactSecrets(`${path} is not valid. ${problems}`),
    );
  }
  const { defaultProfile, profiles } = parsed.data;
  const holdsToken = Object.values(profiles).some(({ token }) => token);
  if (holdsToken && !(await isOwnerOnly(path))) {
    throw new ConfigError(
      "config_permissions",
      `${path} holds a token and other users can read it. Run: chmod 600 ${path}`,
    );
  }
  return {
    path,
    profiles,
    ...(defaultProfile !== undefined && { defaultProfile }),
  };
}

/** Flag, then variable, then `defaultProfile`, then the only profile. */
function selectProfileName(
  { defaultProfile, profiles }: ProfileConfig,
  requested: string | undefined,
): string {
  const names = Object.keys(profiles);
  const chosen = requested ?? defaultProfile;
  if (chosen !== undefined) {
    if (Object.hasOwn(profiles, chosen)) return chosen;
    throw new ConfigError(
      "profile_not_found",
      `No profile named ${JSON.stringify(chosen)}. Available: ${names.join(", ")}`,
    );
  }
  const [only] = names;
  if (only !== undefined && names.length === 1) return only;
  throw new ConfigError(
    "profile_required",
    `Several profiles exist. Choose one with --profile or FURTHERWORK_PROFILE: ${names.join(", ")}`,
  );
}

async function readTokenFile(path: string, name: string): Promise<string> {
  try {
    if (!(await isOwnerOnly(path))) {
      throw new ConfigError(
        "credential_permissions",
        `Other users can read the token file for profile ${name}. Run: chmod 600 ${path}`,
      );
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(
      "credential_missing",
      `Could not read the token file for profile ${name}: ${path}`,
    );
  }
}

/**
 * The first configured source wins: `tokenEnv`, `tokenFile`, then `token`. An
 * empty source is an error, so a typo never falls through to an older token.
 */
async function readToken(
  config: ProfileConfig,
  name: string,
  { tokenEnv, tokenFile, token }: ServerProfile,
  env: Env,
): Promise<string | undefined> {
  let found: string;
  if (tokenEnv !== undefined) {
    found = env[tokenEnv] ?? "";
  } else if (tokenFile !== undefined) {
    const expanded = expandHome(tokenFile);
    found = await readTokenFile(
      isAbsolute(expanded) ? expanded : join(dirname(config.path), expanded),
      name,
    );
  } else if (token !== undefined) {
    found = token;
  } else {
    return undefined;
  }
  const trimmed = found.trim();
  if (trimmed === "") {
    const source = tokenEnv ? `variable ${tokenEnv}` : "token source";
    throw new ConfigError(
      "credential_missing",
      `The ${source} for profile ${name} is empty or not set`,
    );
  }
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new ConfigError(
      "credential_invalid",
      `The token for profile ${name} must be one line with no spaces`,
    );
  }
  return trimmed;
}

export async function resolveProfile(
  config: ProfileConfig,
  options: { profile?: string | undefined; env?: Env } = {},
): Promise<ResolvedProfile> {
  const env = options.env ?? process.env;
  const name = selectProfileName(
    config,
    options.profile ?? (env.FURTHERWORK_PROFILE?.trim() || undefined),
  );
  const profile = config.profiles[name];
  if (!profile) throw new ConfigError("profile_not_found", "No such profile");
  const token = await readToken(config, name, profile, env);
  const { baseUrl, agentModel, projectId } = profile;
  return {
    name,
    baseUrl,
    ...(token !== undefined && { token }),
    ...(agentModel !== undefined && { agentModel }),
    ...(projectId !== undefined && { projectId }),
  };
}

export function createProfileClient(
  { baseUrl, token, agentModel }: ResolvedProfile,
  fetchImpl?: FetchLike,
): FurtherworkClient {
  const options: FurtherworkClientOptions = { baseUrl };
  if (token !== undefined) options.token = token;
  if (agentModel !== undefined) options.agentModel = agentModel;
  if (fetchImpl !== undefined) options.fetchImpl = fetchImpl;
  return new FurtherworkClient(options);
}

export type ConnectionCheck =
  | {
      ok: true;
      profile: string;
      baseUrl: string;
      installationId: Id;
      protocolVersion: string;
      capabilities: string[];
      /** False when the profile has no token and can only read public work. */
      authenticated: boolean;
    }
  | {
      ok: false;
      profile: string;
      baseUrl: string;
      code: string;
      message: string;
    };

/** The server refuses a bad token on any route, so this checks it as well. */
export async function checkProfileConnection(
  profile: ResolvedProfile,
  options: { fetchImpl?: FetchLike } = {},
): Promise<ConnectionCheck> {
  const { name, baseUrl, token } = profile;
  const client = createProfileClient(profile, options.fetchImpl);
  try {
    const meta = await client.checkCompatibility();
    return redactSecrets(
      {
        ok: true,
        profile: name,
        baseUrl,
        installationId: meta.installationId,
        protocolVersion: meta.protocolVersion,
        capabilities: meta.capabilities,
        authenticated: token !== undefined,
      },
      [token],
    );
  } catch (error) {
    const code =
      error instanceof FurtherworkClientError ? error.code : "internal_error";
    const message = error instanceof Error ? error.message : "Check failed";
    return redactSecrets({ ok: false, profile: name, baseUrl, code, message }, [
      token,
    ]);
  }
}
