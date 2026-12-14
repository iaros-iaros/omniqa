import type { OmniqaConfigInput } from "@omniqa/core";

export type { OmniqaConfigInput, OmniqaConfig, ModelRef, Project, Provider, Effort, Role } from "@omniqa/core";

/** Identity helper that gives omniqa.config.ts its types. */
export function defineConfig(config: OmniqaConfigInput): OmniqaConfigInput {
  return config;
}
