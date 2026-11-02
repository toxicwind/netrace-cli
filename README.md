# netrace — phone→PC transfer code race

Full-matrix benchmark of every phone→PC transfer lane, sha256-verified, CSV out.

## Lanes
- `pull` — adb pull (sync protocol) — **WINNER: 35 MB/s asymptote on wireless adb**
- `wnc` — wifi `nc` → PC listener (use an nftables-allowed LAN port, e.g. 25107)
- `rishnc` — Shizuku rish + nc over wifi
- `execout` — adb exec-out cat (slow lane: ~5 MB/s, avoid)
- `tar` — exec-out tar-pipe (same slow lane)
- `b64` — exec-out base64 (sanity: encode overhead)

## Verified findings (2026-11-02, Pixel 9 Pro XL, LAN 5ms RTT)
| lane | 1MB | 5MB | 50MB | 200MB |
|---|---|---|---|---|
| pull | 9.7 | 35.4 | 50.9 | **50.8 MB/s** |
| wnc | 6.7 | 25.3 | **61.6** | **71.0 MB/s** |
| rishnc | 0.4 | 11.2 | 47.2 | 72.5 MB/s |
| execout | — | 7.0 | — | — |

**ANOMALIES:**
1. **wifi-nc WINS at scale** (71 MB/s at 200MB vs pull's 50.8) — RTT-bound at small sizes, saturates the wifi link at large ones. The early "wifi is slow" read was small-payload illusion.
2. **Parallel adb streams DON'T scale** — single adb mux bottleneck (24.4 MB/s combined for 6MB).
3. **pull asymptotes ~35 MB/s over WIFI adb** (mux protocol overhead), but hits 50+ on... the SF capture race proved wifi-nc > pull for >50MB transfers.

**RECOMMENDATION:** >50MB → wifi-nc (or rishnc). <50MB → adb pull. Never exec-out.

## Run
```bash
bun netrace.mjs --sizes 1,5,50,200 --reps 1
# requires: adb wireless device (NETRACE_DEV), PC listener auto via Bun.listen on
# an nftables-allowed port (NETRACE_PORT=25107)
```

Output: `netrace.csv` + per-lane best summary. All payloads sha256-verified end-to-end.

Env: `NETRACE_DEV` (default `10.0.0.77:37397`), `NETRACE_IP` (default `10.0.0.218`), `NETRACE_PORT` (default `25107`), `NETRACE_OUT` (default `/home/toxic/tmp/netrace`).
