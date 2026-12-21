declare module "openclaw/plugin-sdk/sqlite-runtime" {
  export class SqliteWorkerError extends Error {
    readonly code: "closed" | "overloaded" | "unavailable" | "outcome-unknown";
    constructor(
      message: string,
      code: "closed" | "overloaded" | "unavailable" | "outcome-unknown",
    );
  }
  export function hasSqliteWorkerOutcomeUnknown(error: unknown): boolean;
}
