import type { Health } from "@furtherwork/contracts";

export function createHealth(service: Health["service"]): Health {
  return { status: "ok", service };
}
