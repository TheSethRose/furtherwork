import { getHealth } from "@furtherwork/client";
import type { Health } from "@furtherwork/contracts";

export * from "./config";
export * from "./server";
export * from "./tools";

export function getServerHealth(serverUrl: string): Promise<Health> {
  return getHealth(serverUrl);
}
