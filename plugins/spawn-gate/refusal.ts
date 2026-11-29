const retryableCodes = [
  "machine_unavailable", "parent_not_ready", "over_pace", "provider_not_ready", "slots_status_unavailable",
] as const;
type RetryableCode = typeof retryableCodes[number];
type RefusalCode = RetryableCode | "invalid_parent" | "wrong_mode" | "invalid_builder_config" |
  "builder_unavailable" | "builder_timeout" | "builder_output_limit" | "builder_error" |
  "invalid_builder_output" | "provider_not_allowed" | "invalid_machine" |
  "invalid_placement" | "heavy_slots_unsupported" | `builder:${string}`;

export class StartRefusal extends Error {
  constructor(readonly reasonCode: RefusalCode, message: string,
    readonly retryable = retryableCodes.some(code => code === reasonCode)) {
    super(message);
  }
}
