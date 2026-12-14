import type { Health } from "@furtherwork/contracts";
import { createHealth } from "@furtherwork/core";

export function getWorkerHealth(): Health {
  return createHealth("worker");
}
