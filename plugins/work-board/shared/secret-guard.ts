import { AWS_KEY_ID, checkerHits } from "./checker-secrets";

const SECRET_PATTERNS: readonly [string, RegExp][] = [
  [
    "GitHub token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/,
  ],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  [
    "AWS secret key",
    /\b(?:aws[_ -]?)?secret[_ -]?(?:access[_ -]?)?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+]{40}(?:[^A-Za-z0-9/+]|$)/i,
  ],
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[A-Za-z0-9_-]{35}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/],
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI admin key", /\bsk-admin-[A-Za-z0-9_-]{20,}/],
  ["OpenAI API key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/],
];

export class SecretDetectedError extends Error {
  constructor(readonly field: string, readonly pattern: string) {
    super(
      `Cannot save ${field}: detected ${pattern}. Remove the credential and rephrase the reference using a non-secret identifier or placeholder, then retry.`,
    );
    this.name = "SecretDetectedError";
  }
}

export function assertNoSecrets(text: string | undefined, field: string): void {
  if (text === undefined) return;
  for (const [name, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) throw new SecretDetectedError(field, name);
  }
  const hit = checkerHits(text)[0] ?? (AWS_KEY_ID.test(text) ? "aws-access-key" : undefined);
  if (hit) throw new SecretDetectedError(field, hit);
}

export function assertNoSecretsInValue(value: unknown, field: string): void {
  if (typeof value === "string") assertNoSecrets(value, field);
  else if (value && typeof value === "object")
    for (const [key, child] of Object.entries(value)) {
      assertNoSecrets(key, field);
      assertNoSecretsInValue(child, field);
    }
}

/** Shown in place of a host-supplied display name (a bb thread title or preset name) that the secret guard would refuse. */
export const WITHHELD_NAME = "[withheld: name matched the secret check]";

/**
 * A name the host supplies (a thread title, a preset name) cannot be refused without refusing the attach itself, so a value the guard
 * would refuse is replaced by a fixed neutral label where the name is written to a card comment or to an export. Clean values pass unchanged.
 */
export function safeDisplayName<T extends string | null | undefined>(name: T): T | string {
  if (typeof name !== "string") return name;
  try {
    assertNoSecrets(name, "name");
    return name;
  } catch (error) {
    if (error instanceof SecretDetectedError) return WITHHELD_NAME;
    throw error;
  }
}
