import { readFileSync } from "node:fs";
import type { PathEvidence } from "./contract.js";

const metadataPath = new URL(import.meta.url.includes("/dist/") ? "../package.json" : "./package.json", import.meta.url);

const numeric = /^\d+$/;
function parseVersion(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match || match[0] !== value) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some(part => /^0\d+$/.test(part))) return null;
  return { release: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])], prerelease };
}
const packagedVersion: unknown = JSON.parse(readFileSync(metadataPath, "utf8")).version;
const installed = parseVersion(packagedVersion);
if (!installed || typeof packagedVersion !== "string") throw new Error("Slots package version is not valid SemVer");
export const slotsVersion = packagedVersion;

function compareVersion(left: NonNullable<ReturnType<typeof parseVersion>>, right: NonNullable<ReturnType<typeof parseVersion>>) {
  for (const [i, component] of left.release.entries()) {
    if (component !== right.release[i]) return component < right.release[i] ? -1 : 1;
  }
  if (!left.prerelease.length || !right.prerelease.length) return Number(!left.prerelease.length) - Number(!right.prerelease.length);
  for (const [i, part] of left.prerelease.entries()) {
    const other = right.prerelease[i];
    if (other === undefined) return 1;
    if (part === other) continue;
    const number = numeric.test(part), otherNumber = numeric.test(other);
    if (number && otherNumber) return BigInt(part) < BigInt(other) ? -1 : 1;
    if (number !== otherNumber) return number ? -1 : 1;
    return part < other ? -1 : 1;
  }
  return left.prerelease.length - right.prerelease.length;
}

export interface AcquireClient extends PathEvidence {
  outcome?: string;
  setupStep?: string;
  setupError?: string;
  direct?: boolean;
  wrapperVersion?: string;
  commandName?: string;
}

export function wrapperRefusal(client: AcquireClient, requiresVersion: boolean) {
  const submitted = client.wrapperVersion;
  if (submitted === undefined && (client.direct || !requiresVersion)) return null;
  const parsed = parseVersion(submitted);
  const version = parsed ? submitted! : submitted === undefined ? "missing" : "invalid";
  let reason: string;
  if (client.direct) reason = "--direct cannot be combined with --wrapper-version";
  else if (!parsed) reason = submitted === undefined ? "Wrapper version is missing" : "Wrapper version is invalid";
  else {
    const order = compareVersion(parsed, installed!);
    if (order === 0) return null;
    reason = order < 0 ? "Wrapper is older than installed Slots" : "Wrapper is newer than installed Slots";
  }
  return {
    detail: `${reason} (wrapper ${version}; installed ${slotsVersion})`,
    fix: submitted === undefined ? "Print a fresh copy with bb slots wrapper, or pass --direct for an intentional direct CLI call."
      : client.direct ? "Choose either --direct or the printed wrapper."
      : "Print a fresh copy with bb slots wrapper.",
  };
}
