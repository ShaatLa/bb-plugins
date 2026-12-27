import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { availableParallelism, cpus, homedir } from "node:os";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { diskFreeBytes, memoryReadings } from "./runtime.js";
import { parseAssertions, parseDisplay, parseIdle } from "./presence.js";
import { dockerSample, REMOTE_DOCKER_CLI } from "./docker-health.js";
import { slotsHostContract } from "./host-contract.js";
import { cleanInput } from "./input-cleaner.js";
import { reclaimDisk } from "./disk-reclaim.js";
import { mirrorRecover } from "./mirror-recover.js";
import { realDeps, snapshot } from "./orphans-host.js";
import { readCpuSample } from "./cpu-sample.js";

const orphanDeps = realDeps();

const run = async (file: string, args: string[]) => (await promisify(execFile)(file, args, { timeout: 4000, maxBuffer: 1 << 20 })).stdout;
const DISPLAY = 'ObjC.import("CoreGraphics"); $.CGDisplayIsAsleep($.CGMainDisplayID())';

/** Runs on every bb machine: presence and machine-check readings in one call (a failed probe returns null), and the Docker health sample. */
export default experimental_defineHostEntry({
  contract: slotsHostContract,
  handlers: {
    async presence() {
      const [idleSeconds, displayAsleep, media, readings, disk] = await Promise.all([
        run("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"]).then(parseIdle, () => null),
        run("/usr/bin/osascript", ["-l", "JavaScript", "-e", DISPLAY]).then(parseDisplay, () => null),
        run("/usr/bin/pmset", ["-g", "assertions"]).then(parseAssertions, () => null),
        memoryReadings().catch(() => null),
        diskFreeBytes(),
      ]);
      return { idleSeconds, displayAsleep, media, memFreePct: readings?.memFreePct ?? null, load1: readings?.load1 ?? null, diskFreeBytes: disk, cores: Math.max(1, availableParallelism?.() ?? cpus().length) };
    },
    procSnapshot: input => snapshot(orphanDeps, input),
    cpuSample: () => readCpuSample(),
    async dockerHealth({ profile, prefix }) {
      const sample = await dockerSample(join(homedir(), ".colima", profile, "docker.sock"), prefix, Date.now(), AbortSignal.timeout(4500), REMOTE_DOCKER_CLI);
      return {
        files: sample.files, filesUnknown: sample.files ? null : sample.unknown?.files ?? "command-failed",
        containers: sample.containers, containersUnknown: sample.containers ? null : sample.unknown?.containers ?? "command-failed",
      };
    },
    async inputCleanup({ useId }) { return { result: await cleanInput(useId, homedir()) }; },
    reclaimDisk: ({ minFreeBytes }) => reclaimDisk(minFreeBytes),
    mirrorRecover: input => mirrorRecover(input),
  },
});
