// The in-box runner the shell and job tools of a boxed subagent use (runs.ts): POSIX sh, so any Linux box runs it with
// nothing installed. A run lives in .box/runs/<id>/ (command, description, started, pid, log, exit, ended, and killed
// or timedout when it was stopped). It is started detached (nohup, its own process group), so it outlives the exec
// that started it and a home restart; kill stops its whole group. The script is its own first argument, so the
// detached supervisor can run it again.

/** The runner; argv: sh -c RUNNER sh RUNNER <op> <args...>. */
export const RUNNER = `op=$2; runner=$1; shift 2
runs=.box/runs
case "$op" in
start)
  id=$1; cwd=$2; deadline=$3; cmd=$4; description=$5; shift 5
  d=$runs/$id
  mkdir -p "$d"
  printf '%s' "$cmd" > "$d/command"
  printf '%s' "$description" > "$d/description"
  date +%s > "$d/started"
  : > "$d/log"
  # Its own process group (job control), so the exec that started it can end, and its group be killed, without it.
  set -m
  nohup sh -c "$runner" sh "$runner" supervise "$id" "$cwd" "$deadline" "$cmd" "$@" < /dev/null > /dev/null 2>&1 &
  i=0
  while [ ! -f "$d/pid" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done
  ;;
supervise)
  id=$1; cwd=$2; deadline=$3; cmd=$4; shift 4
  d=$runs/$id
  for kv in "$@"; do
    case "$kv" in
      *=@run/*) export "\${kv%%=*}=$PWD/$d/\${kv#*=@run/}" ;;
      *) export "$kv" ;;
    esac
  done
  set -m
  ( cd "$cwd" && exec sh -c "$cmd" ) < /dev/null > "$d/log" 2>&1 &
  child=$!
  echo "$child" > "$d/pid.tmp"; mv "$d/pid.tmp" "$d/pid"
  if [ "$deadline" -gt 0 ]; then
    ( sleep "$deadline"; if [ ! -f "$d/exit" ]; then touch "$d/timedout"; kill -TERM -- "-$child" 2>/dev/null; fi ) > /dev/null 2>&1 &
  fi
  wait "$child"; code=$?
  date +%s > "$d/ended"
  echo "$code" > "$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit"
  ;;
wait)
  d=$runs/$1; n=$(( ($2 + 49) / 50 )); i=0
  while [ ! -f "$d/exit" ] && [ $i -lt $n ]; do sleep 0.05; i=$((i+1)); done
  ;;
status)
  d=$runs/$1; offset=$2; lines=$3; limit=$4
  [ -d "$d" ] || { echo missing; exit 3; }
  state=running; code=-; ended=-
  if [ -f "$d/exit" ]; then
    state=exited; code=$(cat "$d/exit"); ended=$(cat "$d/ended")
    [ -f "$d/killed" ] && state=killed
  fi
  timedout=0; [ -f "$d/timedout" ] && timedout=1
  size=$(wc -c < "$d/log" | tr -d ' ')
  echo "$state $code $(cat "$d/started") $ended $size $timedout $(date +%s)"
  if [ "$lines" -gt 0 ]; then tail -n "$lines" "$d/log" | tail -c "$limit"
  else tail -c +$((offset + 1)) "$d/log" | head -c "$limit"; fi
  ;;
kill)
  d=$runs/$1
  [ -f "$d/pid" ] || exit 0
  pid=$(cat "$d/pid")
  [ -f "$d/exit" ] || touch "$d/killed"
  kill -TERM -- "-$pid" 2>/dev/null
  i=0; while [ ! -f "$d/exit" ] && [ $i -lt 40 ]; do sleep 0.05; i=$((i+1)); done
  [ -f "$d/exit" ] || kill -KILL -- "-$pid" 2>/dev/null
  i=0; while [ ! -f "$d/exit" ] && [ $i -lt 40 ]; do sleep 0.05; i=$((i+1)); done
  ;;
list)
  for d in "$runs"/*/; do
    [ -f "$d/started" ] || continue
    id=$(basename "$d"); state=running; code=-
    if [ -f "$d/exit" ]; then state=exited; code=$(cat "$d/exit"); [ -f "$d/killed" ] && state=killed; fi
    printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$id" "$state" "$code" "$(cat "$d/started")" "$(wc -c < "$d/log" | tr -d ' ')" "$(cat "$d/description")" "$(head -n 1 "$d/command")"
  done
  ;;
esac`
