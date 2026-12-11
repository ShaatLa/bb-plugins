import { it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cpus as osCpus } from "node:os";
import { readCpuSample } from "./cpu-sample.js";
import { createCpuSampler } from "./cpu-sampler.js";
import { CpuStore } from "./cpu-store.js";

// Opt-in hardware measurement: SLOTS_MEASURE_REPORT=/absolute/report.json npx vitest run cpu-sampler.measure.test.ts
// Measures the CPU time of 60 whole sampling steps (one hour of records) on the machine it runs on: the machine-side read, the window arithmetic
// and the stored record. Nothing here waits a minute: the steps run back to back, which costs the same work as steps a minute apart.
it.skipIf(!process.env.SLOTS_MEASURE_REPORT)("measures what 60 CPU-series records cost in CPU time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-cpu-measure-"));
  try {
    const store = new CpuStore(dir);
    const sampler = createCpuSampler({ now: Date.now, monotonic: () => performance.now(), hosts: () => ["host_example"], enabled: () => true, read: () => readCpuSample(), store, warn: () => {} });
    await sampler.step(); // first read: the one-time tick-length lookup and the baseline
    const records = 60;
    const reads = { start: process.cpuUsage() };
    for (let i = 0; i < records; i++) await readCpuSample();
    const readOnly = process.cpuUsage(reads.start);
    const full = { start: process.cpuUsage() };
    for (let i = 0; i < records; i++) await sampler.step();
    const stepped = process.cpuUsage(full.start);
    const time = spawnSync("/usr/bin/time", ["-p", "getconf", "CLK_TCK"], { encoding: "utf8" });
    const getconfSeconds = [...(time.stderr ?? "").matchAll(/^(?:user|sys)\s+([\d.]+)/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
    const ms = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1000;
    const report = { platform: process.platform, arch: process.arch, cpus: osCpus().length, records,
      machineSideReadCpuMsPer60: ms(readOnly), fullStepCpuMsPer60: ms(stepped), cpuMsPerRecord: ms(stepped) / records,
      // One record a minute: 60 records an hour, so the fraction of one core is the per-hour CPU time over 3 600 000 ms.
      corePercentAtOneRecordPerMinute: ms(stepped) / 3_600_000 * 100, getconfOnceCpuMs: getconfSeconds * 1000 };
    await writeFile(process.env.SLOTS_MEASURE_REPORT!, JSON.stringify(report, null, 2) + "\n");
    expect(report.cpuMsPerRecord).toBeLessThan(50);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);
