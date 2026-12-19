#!/usr/bin/env bash
set -euo pipefail

# Bootstrap installer endpoint for curl|bash usage.
# Try the GitHub contents API first (avoids raw CDN cache staleness) and fall
# back to raw.githubusercontent.com if the API is rate-limited or unreachable.
INSTALLER_REF="${YAEMIPASTE_INSTALLER_REF:-main}"
API_URL="${YAEMIPASTE_INSTALLER_API_URL:-https://api.github.com/repos/emiliauh/yaemipaste/contents/install.sh?ref=${INSTALLER_REF}}"
RAW_URL="${YAEMIPASTE_INSTALLER_RAW_URL:-https://raw.githubusercontent.com/emiliauh/yaemipaste/${INSTALLER_REF}/install.sh}"

if ! command -v curl >/dev/null 2>&1; then
  printf 'curl is required to run the Yaemipaste installer.\n' >&2
  exit 1
fi

TMP_SCRIPT="$(mktemp)"

cleanup() {
  rm -f "$TMP_SCRIPT"
}
trap cleanup EXIT

cache_busted_url() {
  local base_url="$1"
  if [[ "$base_url" != http://* && "$base_url" != https://* ]]; then
    printf '%s' "$base_url"
    return 0
  fi
  local sep='?'
  [[ "$base_url" == *\?* ]] && sep='&'
  printf '%s%scache_bust=%s' "$base_url" "$sep" "$(date +%s)"
}

is_valid_installer_script() {
  local file_path="$1"
  [[ -s "$file_path" ]] || return 1
  local first_line=""
  IFS= read -r first_line < "$file_path" || true
  [[ "$first_line" == "#!/usr/bin/env bash"* ]]
}

if ! curl -fsSL \
  --connect-timeout 10 \
  --max-time 60 \
  -H 'Accept: application/vnd.github.raw+json' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  "$(cache_busted_url "$API_URL")" \
  -o "$TMP_SCRIPT" || ! is_valid_installer_script "$TMP_SCRIPT"; then
  if ! curl -fsSL \
    --connect-timeout 10 \
    --max-time 60 \
    "$(cache_busted_url "$RAW_URL")" \
    -o "$TMP_SCRIPT" || ! is_valid_installer_script "$TMP_SCRIPT"; then
    printf 'Failed to download a valid Yaemipaste installer script (ref: %s).\nCheck DNS/network access or clone https://github.com/emiliauh/yaemipaste and run ./install.sh directly.\n' "$INSTALLER_REF" >&2
    exit 1
  fi
fi

if [[ -t 0 || $# -gt 0 ]]; then
  bash "$TMP_SCRIPT" "$@"
elif { true </dev/tty; } 2>/dev/null; then
  # curl | bash consumes stdin; reopen the terminal for the guided installer.
  bash "$TMP_SCRIPT" "$@" </dev/tty
else
  printf 'The guided installer needs an interactive terminal. Clone the repository or pass --action and --yes.\n' >&2
  exit 1
fi
