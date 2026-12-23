#!/bin/bash
# The nightly job's log files: one per week (or day, or month), short enough to
# read, and never a lost line. Takes the code that both update scripts carry and
# runs it on chosen dates, in a folder with a space in its name.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
fails=0
ok()  { echo "  ok: $1"; }
bad() { echo "  FAIL: $1"; fails=$((fails + 1)); }

T=$(mktemp -d "${TMPDIR:-/tmp}/webswr-log.XXXXXX") && T=$(cd "$T" && pwd -P) || exit 1
trap 'rm -rf "$T"' EXIT
export TZ=UTC
MONDAY=1734912000   # 2024-12-23, 00:00 UTC. All dates below lie in the past: a file
                    # that a run creates has today's date until `run` sets it back.

# `date` as it would answer at $NOW. Printing some other moment (-d @N, or -r N on
# a Mac) is left to the real one.
mkdir -p "$T/bin"
cat > "$T/bin/date" <<'STUB'
#!/bin/sh
case "$*" in
  "-u +"*) /bin/date -u -d "@$NOW" "$2" 2>/dev/null || /bin/date -u -r "$NOW" "$2" ;;
  *) exec /bin/date "$@" ;;
esac
STUB
chmod +x "$T/bin/date"

# run DAYS HOURS TEXT -- one run, so long after that Monday, that logs TEXT.
run() {
  local now=$((MONDAY + $1 * 86400 + $2 * 3600)) log
  log=$(NOW=$now BASE="$W" PATH="$T/bin:$PATH" /bin/bash -c '
    eval "$1"
    echo "$2" >> "$LOG"
    echo "$LOG"' _ "$code" "$3" 2>&1) || { bad "$name: the run on day $1 stopped: $log"; return; }
  # The file was last written then, not now.
  touch -t "$(/bin/date -d "@$now" +%Y%m%d%H%M 2>/dev/null || /bin/date -r "$now" +%Y%m%d%H%M)" "$log"
}
fresh() { W="$T/web root"; rm -rf "$W"; mkdir -p "$W"; printf '%s' "${1-}" > "$W/config.webswr"; }
files() { (cd "$W/logs" && echo *); }
# same LABEL GOT WANTED
same() { if [ "$2" = "$3" ]; then ok "$name: $1"; else bad "$name: $1 (got: $2 -- wanted: $3)"; fi; }
flat() { tr '\n' '/' < "$1"; }

for script in update.sh deploy/bin/webswr-update.sh; do
  name=$(basename "$script")
  # The block itself, under the script's own shell options and settings reader.
  code="$(grep -E '^set -|^cfg\(\) ' "$ROOT/$script"; sed -n '/^# >>> log file/,/^# <<< log file/p' "$ROOT/$script")"
  case "$code" in "set -"*"cfg() "*open_log*) ;; *) bad "$name: no log file block"; continue ;; esac

  fresh
  run 2 10 first
  same "the first run starts this week's file" "$(files)" "week-of-2024-12-23.log"
  same "update.log leads to it" "$(readlink "$W/update.log") $(cat "$W/update.log")" "logs/week-of-2024-12-23.log first"
  same "only the owner can read the logs" "$(ls -ld "$W/logs" "$W/logs/week-of-2024-12-23.log" | cut -c1-10 | tr '\n' ' ')" "drwx------ -rw------- "

  run 6 23 sunday
  run 7 0 monday
  same "Sunday belongs to the week, with a blank line in between" "$(flat "$W/logs/week-of-2024-12-23.log")" "first//sunday/"
  same "Monday starts a new file, and update.log follows" "$(flat "$W/update.log") $(readlink "$W/update.log")" "monday/ logs/week-of-2024-12-30.log"
  run 11 10 new-year
  run 14 10 january
  same "a week that crosses New Year stays in one file" "$(flat "$W/logs/week-of-2024-12-30.log")" "monday//new-year/"
  same "files are named so that they sort by date" "$(files)" "week-of-2024-12-23.log week-of-2024-12-30.log week-of-2025-01-06.log"

  # The setting, written as people might write it (the last one as Windows would).
  wrong=""
  for pair in "day 2024-12-25" "daily 2024-12-25" "month 2024-12" "monthly 2024-12" "week week-of-2024-12-23" \
              "fortnight week-of-2024-12-23" " week-of-2024-12-23" "day$(printf '\r') 2024-12-25"; do
    fresh "LOG_PERIOD=${pair% *}
"
    run 2 10 x
    [ "$(files)" = "${pair##* }.log" ] || wrong="$wrong '${pair% *}' gives $(files);"
  done
  same "LOG_PERIOD takes day, week or month; anything else means week" "$wrong" ""
  fresh "LOG_PERIOD=day
"
  run 2 10 a; run 2 23 b; run 3 0 c
  same "with LOG_PERIOD=day, each day has its own file" "$(files): $(flat "$W/logs/2024-12-25.log")" "2024-12-25.log 2024-12-26.log: a//b/"

  # The one long log from before, with the older part that size rotation left.
  fresh
  seq 1 7000 > "$W/update.log.1"; seq 7001 17000 > "$W/update.log"
  run 2 10 new
  same "the old long log is kept whole, in order" "$(cksum < "$W/logs/until-2024-12-25.log")" "$(seq 1 17000 | cksum)"
  same "and update.log is short again" "$(cat "$W/update.log") $([ -e "$W/update.log.1" ] && echo leftover)" "new "
  rm "$W/update.log"; echo edited > "$W/update.log"   # what some editors do to a link
  run 2 11 again
  same "a link that an editor replaced loses nothing" "$(tail -1 "$W/logs/until-2024-12-25.log") $(flat "$W/update.log")" "edited new//again/"

  # Seventy older files, the oldest ones with the highest names, and one that is no log.
  fresh
  mkdir -p "$W/logs"; echo keep > "$W/logs/notes.txt"
  for n in $(seq 10 79); do
    touch -t "2023$(printf '%02d%02d' $((n / 28 + 1)) $((n % 28 + 1)))0000" "$W/logs/old-$((99 - n)).log"
  done
  run 2 10 last
  same "the newest 60 files are kept, by age and not by name" \
    "$(ls "$W/logs" | grep -c '\.log$') $(cd "$W/logs" && ls old-7[89].log notes.txt 2>/dev/null | tr '\n' ' ')$(cat "$W/update.log")" \
    "60 notes.txt old-78.log last"
done

echo ""
if [ "$fails" -eq 0 ]; then echo "UPDATE LOGS: all checks passed"; else echo "UPDATE LOGS: $fails FAILED"; fi
exit "$fails"
