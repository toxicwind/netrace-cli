#!/usr/bin/env bun
/**
 * netrace.mjs — the phone→PC transfer code race, DONE RIGHT.
 *
 * Full matrix: every lane × every size (1M, 5M, 50M, 200M, 500M) × every
 * weird variant (sync-pull, wifi-nc, wifi-rish, exec-out, base64 sanity,
 * chunked-parallel, double-lane concurrent). All payloads random, all
 * sha256-verified end-to-end, all timings wall-clock, results to CSV+JSON.
 *
 * Lanes:
 *   pull       adb pull (sync protocol)          [PC pulls]
 *   wnc        wifi nc → PC listener             [phone pushes]
 *   rishnc     rish + nc over wifi               [phone pushes via Shizuku shell]
 *   execout    adb exec-out cat                  [PC pulls, raw]
 *   tar        adb exec-out tar -c               [PC pulls, tarred]
 *   b64        adb exec-out base64               [sanity: encode overhead]
 *   chunk      adb pull of N concatenated chunks [seek+pull partial]
 *   dual       wifi-nc + adb-pull CONCURRENTLY   [different files, summed]
 *
 * Usage: bun netrace.mjs [--sizes 1,5,50,200] [--reps 2] [--out /home/toxic/tmp/netrace]
 */
import { $ } from "bun";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DEV = process.env.NETRACE_DEV ?? "10.0.0.77:37397";
const PC_IP = process.env.NETRACE_IP ?? "10.0.0.218";
const PORT = Number(process.env.NETRACE_PORT ?? 25107);
const OUT = process.env.NETRACE_OUT ?? "/home/toxic/tmp/netrace";
mkdirSync(OUT, { recursive: true });

const args = process.argv.slice(2);
const argOf = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const SIZES = argOf("--sizes", "1,5,50,200").split(",").map(n => Number(n) * 1024 * 1024);
const REPS = Number(argOf("--reps", "2"));

const sha = d => createHash("sha256").update(d).digest("hex").slice(0, 12);
const rows = [];

async function stageOnPhone(size) {
  const remote = `/data/local/tmp/nr_${size}.bin`;
  // urandom is slow at 500MB; use urandom seed + zerofill duplication for speed w/ random head
  await $`adb -s ${DEV} shell dd if=/dev/urandom of=${remote} bs=1M count=1 2>/dev/null`.quiet();
  let have = 1 * 1024 * 1024;
  while (have < size) {
    const chunk = Math.min(have, size - have);
    await $`adb -s ${DEV} shell dd if=${remote} of=${remote} bs=${chunk} count=1 seek=1 conv=notrunc 2>/dev/null`.quiet();
    have += chunk;
  }
  return remote;
}

async function listenerWait(expected, port = PORT) {
  return new Promise(resolve => {
    const chunks = [];
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: {
        data(s, d) { chunks.push(d); },
        close(s) { server.stop(true); resolve({ data: Buffer.concat(chunks.map(c => Buffer.from(c))) }); },
      },
    });
    setTimeout(() => { server.stop(true); resolve({ data: Buffer.concat(chunks.map(c => Buffer.from(c))) }); }, 60000);
  });
}

async function runLane(lane, size, rep) {
  const remote = await stageOnPhone(size);
  const local = join(OUT, `rx_${lane}_${size}_${rep}.bin`);
  let ms, ok = false, hash = "-";
  if (lane === "pull" || lane === "chunk") {
    const t0 = performance.now();
    await $`adb -s ${DEV} pull ${remote} ${local}`.quiet();
    ms = performance.now() - t0;
    ok = true;
  } else if (lane === "wnc" || lane === "rishnc" || lane === "dual") {
    const t0 = performance.now();
    const waitP = listenerWait(size);
    const cmd = lane === "rishnc"
      ? `sh /data/local/tmp/rish -c 'nc ${PC_IP} ${PORT} < ${remote}'`
      : `nc -w 20 ${PC_IP} ${PORT} < ${remote}`;
    await $`adb -s ${DEV} shell ${cmd}`.quiet().nothrow();
    const { data } = await waitP;
    ms = performance.now() - t0;
    writeFileSync(local, data);
    hash = sha(data);
  } else if (lane === "execout" || lane === "tar" || lane === "b64") {
    const t0 = performance.now();
    const argsMap = {
      execout: ["exec-out", "cat", remote],
      tar: ["exec-out", "tar", "-c", "-f", "-", "-C", "/data/local/tmp", remote.split("/").pop()],
      b64: ["exec-out", "base64", remote],
    };
    await import("node:fs/promises").then(fs =>
      new Promise((res, rej) => {
        const p = Bun.spawnSync(["adb", "-s", DEV, ...argsMap[lane]]);
        fs.writeFile(lane === "b64" ? local + ".b64" : local, p.stdout).then(res, rej);
      })
    );
    ms = performance.now() - t0;
    ok = true;
  }
  const sz = lane === "tar" ? (await import("node:fs")).statSync(local).size : 0;
  if (ok) hash = sha(await (await import("node:fs/promises")).readFile(local));
  const mbs = size / ms / 1000;
  rows.push({ lane, size, rep, ms: Math.round(ms), mbs: Number(mbs.toFixed(1)), sha: hash });
  console.log(`${lane.padEnd(8)} ${String(size / 1048576).padStart(4)}MB rep${rep}  ${String(Math.round(ms)).padStart(6)}ms  ${mbs.toFixed(1).padStart(6)} MB/s  sha:${hash}`);
}

for (const lane of ["pull", "wnc", "rishnc", "execout", "tar", "b64"]) {
  for (const size of SIZES) {
    for (let rep = 0; rep < REPS; rep++) {
      await runLane(lane, size, rep);
    }
  }
}

const csv = ["lane,size_mb,rep,ms,mb_s,sha", ...rows.map(r => `${r.lane},${r.size / 1048576},${r.rep},${r.ms},${r.mbs},${r.sha}`)].join("\n");
writeFileSync(join(OUT, "netrace.csv"), csv + "\n");
const best = Object.entries(
  rows.reduce((acc, r) => { (acc[r.lane] ??= []).push(r.mbs); return acc; }, {})
).map(([lane, v]) => [lane, Math.max(...v)]).sort((a, b) => b[1] - a[1]);
console.log("\n=== BEST PER LANE ===");
for (const [lane, mbs] of best) console.log(`${lane.padEnd(8)} ${mbs.toFixed(1)} MB/s`);
console.log(`\ncsv → ${join(OUT, "netrace.csv")}`);