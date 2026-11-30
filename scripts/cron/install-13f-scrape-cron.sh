#!/usr/bin/env bash
# Install (or update) production crontab for the heavy 13F import job.
#
# Usage (on the production server, from repo root):
#   bash scripts/cron/install-13f-scrape-cron.sh
#   bash scripts/cron/install-13f-scrape-cron.sh --time 03:00 --tz Europe/Berlin
#   bash scripts/cron/install-13f-scrape-cron.sh --window current
#   bash scripts/cron/install-13f-scrape-cron.sh --window q3-2026
#   bash scripts/cron/install-13f-scrape-cron.sh --daily
#
# Default window=current: installs cron lines for the active SEC 13F season
# (today in America/New_York), e.g. Q3 → Oct 1–Nov 16, Q4 → Dec 31–Feb 16.
#
# Note: calendar October is Q3 filing season (period ended Sep 30), not Q4.
# Q4 filings open Dec 31 and run through mid-February.
#
# Preserves other crontab entries (including InvestAtlant daily-scrape).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WRAPPER="$ROOT/scripts/cron/run-13f-scrape.sh"
BOOT_LOG="$ROOT/data/logs/cron-13f-scrape.log"
MARKER="# InvestAtlant 13f-scrape"
TIME="03:00"
TZ_NAME="Europe/Berlin"
# current | daily | q1 | q2 | q3 | q4 | q3-2026 | q2-2026 | …
WINDOW="current"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --time)
      TIME="${2:?}"
      shift 2
      ;;
    --tz)
      TZ_NAME="${2:?}"
      shift 2
      ;;
    --window)
      WINDOW="${2:?}"
      shift 2
      ;;
    --daily)
      WINDOW="daily"
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

chmod +x "$ROOT/scripts/cron/"*.sh
mkdir -p "$ROOT/data/logs"

if ! command -v crontab >/dev/null 2>&1; then
  echo "crontab not found. Install cron on the server first." >&2
  exit 1
fi

HOUR="${TIME%%:*}"
MIN="${TIME##*:}"
if [[ ! "$HOUR" =~ ^[0-9]+$ ]] || [[ ! "$MIN" =~ ^[0-9]+$ ]]; then
  echo "Invalid --time (use HH:MM, e.g. 03:00)" >&2
  exit 1
fi

BASH_BIN="$(command -v bash || echo /bin/bash)"

# Resolve "current" from US Eastern calendar (matches src/jobs/thirteenFFilingWindows.ts).
resolve_current_quarter() {
  local ymd month day year
  ymd="$(TZ=America/New_York date +%Y-%m-%d)"
  year="${ymd:0:4}"
  month="${ymd:5:2}"
  day="${ymd:8:2}"
  # Q4 spillover: Jan 1 – Feb 16 → prior year's Q4
  if [[ "$month" == "01" ]] || { [[ "$month" == "02" ]] && ((10#$day <= 16)); }; then
    echo "q4-$((year - 1))"
    return
  fi
  if [[ "$ymd" > "$year-03-30" && "$ymd" < "$year-05-16" ]]; then
    echo "q1-$year"
    return
  fi
  if [[ "$ymd" > "$year-06-29" && "$ymd" < "$year-08-15" ]]; then
    echo "q2-$year"
    return
  fi
  if [[ "$ymd" > "$year-09-29" && "$ymd" < "$year-11-17" ]]; then
    echo "q3-$year"
    return
  fi
  if [[ "$ymd" > "$year-12-30" ]]; then
    echo "q4-$year"
    return
  fi
  echo ""
}

if [[ "$WINDOW" == "current" ]]; then
  WINDOW="$(resolve_current_quarter)"
  if [[ -z "$WINDOW" ]]; then
    echo "No active 13F filing window today (US Eastern). Use --window q3 / q4 / daily, or wait until the season opens." >&2
    echo "  Q1: Mar 31–May 15 | Q2: Jun 30–Aug 14 | Q3: Sep 30–Nov 16 | Q4: Dec 31–Feb 16" >&2
    exit 1
  fi
  echo "Resolved --window current → $WINDOW"
fi

# Normalize aliases: q3 → q3-<year>, q3-2026 stays
case "$WINDOW" in
  q1|q2|q3|q4)
    WINDOW="${WINDOW}-$(TZ=America/New_York date +%Y)"
    # Q4 in Jan/Feb should target prior year
    if [[ "$WINDOW" == q4-* ]]; then
      mon="$(TZ=America/New_York date +%m)"
      if [[ "$mon" == "01" || "$mon" == "02" ]]; then
        WINDOW="q4-$(( $(TZ=America/New_York date +%Y) - 1 ))"
      fi
    fi
    ;;
esac

append_window_lines() {
  local label="$1"
  shift
  local year="${label##*-}"
  local q="${label%%-*}"
  case "$q" in
    q1)
      # Mar 31 – May 15
      CRON_LINES+=("$MIN $HOUR 31 3 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-30 4 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-15 5 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      ;;
    q2)
      # Jun 30 – Aug 14
      CRON_LINES+=("$MIN $HOUR 30-31 6 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-31 7 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-14 8 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      ;;
    q3)
      # Sep 30 – Nov 16 (often called “Q4 season” on the calendar — still Q3 reports)
      CRON_LINES+=("$MIN $HOUR 30 9 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-31 10 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-16 11 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      ;;
    q4)
      # Dec 31 – Feb 16 (spans year boundary)
      CRON_LINES+=("$MIN $HOUR 31 12 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-31 1 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      CRON_LINES+=("$MIN $HOUR 1-16 2 * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
      ;;
    *)
      echo "Unknown quarter in window label: $label" >&2
      exit 1
      ;;
  esac
  # year is unused in cron month/day form but kept for logging clarity
  : "$year"
}

CRON_LINES=()
case "$WINDOW" in
  daily)
    CRON_LINES+=("$MIN $HOUR * * * $BASH_BIN $WRAPPER >> $BOOT_LOG 2>&1 $MARKER")
    ;;
  q1-*|q2-*|q3-*|q4-*)
    append_window_lines "$WINDOW"
    ;;
  *)
    echo "Unknown --window (use current, daily, q1, q2, q3, q4, or q3-2026)" >&2
    exit 1
    ;;
esac

EXISTING="$(crontab -l 2>/dev/null || true)"
FILTERED="$(printf '%s\n' "$EXISTING" | grep -v "$MARKER" || true)"

TMP="$(mktemp)"
{
  if ! printf '%s\n' "$FILTERED" | grep -q '^SHELL='; then
    echo "SHELL=$BASH_BIN"
  fi
  if ! printf '%s\n' "$FILTERED" | grep -q '^HOME='; then
    echo "HOME=${HOME:-/root}"
  fi
  if ! printf '%s\n' "$FILTERED" | grep -q '^PATH='; then
    echo "PATH=/usr/local/bin:/usr/bin:/bin"
  fi
  if ! printf '%s\n' "$FILTERED" | grep -q '^CRON_TZ='; then
    echo "CRON_TZ=$TZ_NAME"
  else
    # Refresh TZ to the requested one for consistency
    FILTERED="$(printf '%s\n' "$FILTERED" | grep -v '^CRON_TZ=')"
    echo "CRON_TZ=$TZ_NAME"
  fi
  printf '%s\n' "$FILTERED" | sed '/^$/d'
  for line in "${CRON_LINES[@]}"; do
    echo "$line"
  done
} >"$TMP"
crontab "$TMP"
rm -f "$TMP"

echo "Installed 13F scrape cron (window=$WINDOW time=$TIME tz=$TZ_NAME):"
crontab -l
echo ""
echo "Dated logs: $ROOT/data/logs/13f-scrape-YYYY-MM-DD.log"
echo "Cron stderr: $BOOT_LOG"
echo "Full run now: bash $WRAPPER"
echo "Dry-run:      npm run job:13f-scrape:dry"
