import { z } from "zod";

export * from "./bundle";
export * from "./records";
export * from "./workflow";

export const healthSchema = z.strictObject({
  status: z.literal("ok"),
  service: z.enum(["web", "worker", "mcp"]),
});

export type Health = z.infer<typeof healthSchema>;
