#!/usr/bin/env bash
set -euo pipefail
PID="${1:?pid}"
INTERVAL="${2:-5}"
OUT="/tmp/mybuddy_mem_$(date +%Y%m%d_%H%M%S).csv"
CG="$(awk -F: '$1=="0"{print $3}' "/proc/${PID}/cgroup")"
CG_DIR="/sys/fs/cgroup${CG}"
echo "ts,cg_current_mb,cg_peak_mb,anon_mb,file_mb,mybuddy_rss_mb,children_rss_mb,proc_count,top_procs" > "$OUT"
echo "OUT=$OUT"
while kill -0 "$PID" 2>/dev/null; do
  TS="$(date +%H:%M:%S)"
  CUR="$(awk '{printf "%.1f", $1/1048576}' "${CG_DIR}/memory.current")"
  PEAK="$(awk '{printf "%.1f", $1/1048576}' "${CG_DIR}/memory.peak")"
  ANON="$(awk '$1=="anon"{printf "%.1f", $2/1048576}' "${CG_DIR}/memory.stat")"
  FILE="$(awk '$1=="file"{printf "%.1f", $2/1048576}' "${CG_DIR}/memory.stat")"
  PROCS="$(tr '\n' ',' < "${CG_DIR}/cgroup.procs" | sed 's/,$//')"
  STATS="$(ps -o pid=,rss=,comm= -p "$PROCS" 2>/dev/null | awk '
    { cnt++; rss_mb=$2/1024.0; if ($3 ~ /mybuddy|electron|chrome/) mb+=rss_mb; else ch+=rss_mb }
    END { printf "%.1f,%.1f,%d", mb, ch, cnt }')"
  TOP="$(ps -o pid=,rss=,comm= --sort=-rss -p "$PROCS" 2>/dev/null | head -n 4 | awk '{printf "%s(%s:%.0fM);", $3, $1, $2/1024}')"
  echo "${TS},${CUR},${PEAK},${ANON},${FILE},${STATS},\"${TOP}\"" | tee -a "$OUT"
  sleep "$INTERVAL"
done
