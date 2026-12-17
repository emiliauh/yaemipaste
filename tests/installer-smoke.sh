#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Sourcing exposes installer functions without running its interactive entrypoint.
source "$ROOT/install.sh"

[[ "$DEFAULT_BRANCH" == "main" ]]

temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

# A fresh configuration must create backend-compatible secrets even when the
# installer is launched from a directory unrelated to the install directory.
INSTALL_DIR="$temp_dir/fresh-install"
mkdir -p "$INSTALL_DIR"
cp "$ROOT/.env.example" "$INSTALL_DIR/.env.example"
YES=1
PUBLIC_URL_OVERRIDE="http://example.test:8080"
configure_env
fresh_jwt="$(env_get JWT_SECRET "")"
fresh_bearer="$(env_get AUTH_ADMIN_BEARER "")"
fresh_image_tag="$(env_get YAEMIPASTE_IMAGE_TAG "")"
[[ "$fresh_jwt" =~ ^[a-f0-9]{64}$ ]]
[[ "$fresh_bearer" =~ ^[a-f0-9]{64}$ ]]
[[ "$fresh_image_tag" == "main" ]]
[[ "$(stat -c '%a' "$INSTALL_DIR/.env")" == "600" ]]

INSTALL_DIR="$temp_dir/legacy-install"
mkdir -p "$INSTALL_DIR"
cp "$ROOT/.env.example" "$INSTALL_DIR/.env.example"
cat > "$INSTALL_DIR/.env" <<'EOF'
PASTE_URL=http://example.test:8080
YAEMIPASTE_IMAGE_TAG=nestjs-rewrite
JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
AUTH_ADMIN_BEARER=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789
EOF
configure_env
[[ "$(env_get YAEMIPASTE_IMAGE_TAG "")" == "main" ]]

# Fresh installs have no quota, the retired default migrates away, and an
# operator's own quota survives an update.
[[ "$(INSTALL_DIR="$temp_dir/fresh-install" env_get MAX_UPLOAD_DIR_SIZE "")" == "0" ]]
INSTALL_DIR="$temp_dir/legacy-quota-install"
mkdir -p "$INSTALL_DIR"
cp "$ROOT/.env.example" "$INSTALL_DIR/.env.example"
cat > "$INSTALL_DIR/.env" <<'EOF'
PASTE_URL=http://example.test:8080
MAX_UPLOAD_DIR_SIZE=10GiB
JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
AUTH_ADMIN_BEARER=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789
EOF
configure_env
[[ "$(env_get MAX_UPLOAD_DIR_SIZE "")" == "0" ]]
sed -i 's/^MAX_UPLOAD_DIR_SIZE=.*/MAX_UPLOAD_DIR_SIZE=500GiB/' "$INSTALL_DIR/.env"
configure_env
[[ "$(env_get MAX_UPLOAD_DIR_SIZE "")" == "500GiB" ]]

INSTALL_DIR="$temp_dir/claim-install"
mkdir -p "$INSTALL_DIR"
touch "$INSTALL_DIR/$COMPOSE_FILE"
cat > "$INSTALL_DIR/.env" <<'EOF'
PASTE_URL=http://127.0.0.1:8080
UI_PORT=8080
JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
AUTH_ADMIN_BEARER=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789
AUTH_ADMIN_BASE_URL=http://127.0.0.1:8080/auth/admin
AUTH_ADMIN_CLAIM_INIT_PATH=/claim/init
EOF

http_json() {
  [[ "$1" == "POST" ]]
  [[ "$2" == "http://127.0.0.1:8080/auth/admin/claim/init" ]]
  [[ "$3" == '{"reset":false}' ]]
  [[ "$4" == "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789" ]]
  HTTP_STATUS="200"
  HTTP_BODY='{"token":"installer-smoke-claim-token","expires_at":9999999999}'
}

claim_output="$(init_admin_claim 0 2>&1)"
[[ "$claim_output" == *"installer-smoke-claim-token"* ]]

http_json() {
  if [[ "$1" == "POST" ]]; then
    HTTP_STATUS="409"
    HTTP_BODY='{"detail":"An administrator already exists"}'
  else
    [[ "$1" == "GET" ]]
    HTTP_STATUS="200"
    HTTP_BODY='{"admin_exists":true,"pending_claim":false,"claim_available":false}'
  fi
}

existing_admin_output="$(init_admin_claim 0 2>&1)"
[[ "$existing_admin_output" == *"AUTH_ADMIN_BEARER is for installer requests, not admin-panel login"* ]]

http_json() {
  if [[ "$1" == "POST" ]]; then
    HTTP_STATUS="409"
    HTTP_BODY='{"detail":"An administrator already exists"}'
  else
    HTTP_STATUS="200"
    HTTP_BODY='{"admin_exists":false,"pending_claim":false,"claim_available":false}'
  fi
}

if mismatched_admin_output="$(init_admin_claim 0 2>&1)"; then
  false
fi
[[ "$mismatched_admin_output" == *"did not confirm it"* ]]

INSTALL_DIR="$temp_dir/install"
mkdir -p "$INSTALL_DIR"
touch "$INSTALL_DIR/$COMPOSE_FILE"

cat > "$INSTALL_DIR/.env" <<'EOF'
PASTE_URL=http://192.168.16.162:8080
UI_PORT=8080
JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
AUTH_ADMIN_BEARER=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789
COMPOSE_PROFILES=ui,api
DEPLOYMENT_IMAGE_MODE=pull
EOF

read_auth_settings
[[ "$AUTH_ADMIN_BASE_URL_VALUE" == "http://127.0.0.1:8080/auth/admin" ]]
[[ "$AUTH_REGISTER_URL_VALUE" == "http://192.168.16.162:8080/auth/register" ]]
rotation_first="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
rotation_second="abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
AUTH_ADMIN_BEARER_VALUE="  ${rotation_first}, ${rotation_second}"
[[ "$(read_admin_bearer)" == "$rotation_first" ]]

compose_env_file=""
compose_project_directory=""
run() {
  if [[ "$1" == "rm" || "$1" == "docker" ]]; then
    "$@"
    return 0
  fi
  [[ "$1" == "mock-compose" ]]
  [[ "$2" == "--env-file" ]]
  compose_env_file="$3"
  [[ "$4" == "--project-directory" ]]
  compose_project_directory="$5"
  [[ -f "$compose_env_file" ]]
  if [[ "$*" == *" config" ]]; then
    [[ "$compose_env_file" == "$INSTALL_DIR/.env" ]]
    [[ "$compose_project_directory" == "$INSTALL_DIR" ]]
    [[ "$(awk -F= '$1 == "JWT_SECRET" { print $2 }' "$compose_env_file")" != "" ]]
    [[ "$(awk -F= '$1 == "AUTH_ADMIN_BEARER" { print $2 }' "$compose_env_file")" != "" ]]
  else
    [[ "$(awk -F= '$1 == "JWT_SECRET" { print $2 }' "$compose_env_file")" == "uninstall-placeholder" ]]
    [[ "$(awk -F= '$1 == "AUTH_ADMIN_BEARER" { print $2 }' "$compose_env_file")" == "uninstall-placeholder" ]]
    [[ "$(awk -F= '$1 == "YAEMIPASTE_IMAGE_TAG" { print $2 }' "$compose_env_file")" == "uninstall-placeholder" ]]
  fi
}

COMPOSE_CMD=(mock-compose)
old_dir="$PWD"
cd /tmp
compose config
cd "$old_dir"
normal_compose_env_file="$compose_env_file"
normal_compose_project_directory="$compose_project_directory"
[[ "$normal_compose_env_file" == "$INSTALL_DIR/.env" ]]
[[ "$normal_compose_project_directory" == "$INSTALL_DIR" ]]

ensure_runtime_prereqs() { COMPOSE_CMD=(mock-compose); }
confirm_count=0
confirm() {
  [[ "$YES" -eq 1 ]] && return 0
  confirm_count=$((confirm_count + 1))
  [[ "$confirm_count" -lt 3 ]]
}
prompt() { printf 'DELETE'; }
fake_container_output=""
fake_removed_containers=""
fake_volume_output=""
fake_removed_volumes=""
docker() {
  case "$1" in
    ps)
      printf '%s' "$fake_container_output"
      ;;
    rm)
      [[ "$2" == "-f" ]]
      fake_removed_containers="${*:3}"
      ;;
    volume)
      case "$2" in
        ls)
          printf '%s' "$fake_volume_output"
          ;;
        inspect)
          [[ -n "$fake_volume_output" && "$3" == "$fake_volume_output" ]]
          ;;
        rm)
          fake_removed_volumes="${*:3}"
          fake_volume_output=""
          ;;
        *)
          return 1
          ;;
      esac
      ;;
    network)
      [[ "$2" == "ls" ]]
      ;;
    *)
      return 1
      ;;
  esac
}

fake_volume_output="legacy-compose-auth"
fake_removed_volumes=""
stack_uninstall
[[ ! -e "$compose_env_file" ]]
[[ "$fake_removed_volumes" == "legacy-compose-auth" ]]

INSTALL_DIR="$temp_dir/partial-install"
mkdir -p "$INSTALL_DIR"
printf 'partial installation\n' > "$INSTALL_DIR/README.partial"
YES=1
confirm_count=0
stack_uninstall
[[ ! -e "$INSTALL_DIR" ]]

INSTALL_DIR="$temp_dir/partial-with-containers"
mkdir -p "$INSTALL_DIR"
printf 'partial installation\n' > "$INSTALL_DIR/README.partial"
fake_container_output=$'stale-container-a\nstale-container-b'
fake_removed_containers=""
confirm_count=0
stack_uninstall
[[ "$fake_removed_containers" == "stale-container-a stale-container-b" ]]
[[ ! -e "$INSTALL_DIR" ]]
fake_container_output=""

INSTALL_DIR="$temp_dir/missing-volume-install"
fake_volume_output="legacy-auth-volume"
fake_removed_volumes=""
YES=1
stack_uninstall
[[ "$fake_removed_volumes" == "legacy-auth-volume" ]]
[[ -z "$fake_volume_output" ]]

INSTALL_DIR="$temp_dir/yes-partial-install"
mkdir -p "$INSTALL_DIR"
printf 'partial installation\n' > "$INSTALL_DIR/README.partial"
YES=1
stack_uninstall
[[ ! -e "$INSTALL_DIR" ]]
YES=0

INSTALL_DIR="$temp_dir/missing-install"
fake_container_output="orphaned-container"
fake_removed_containers=""
YES=1
stack_uninstall
[[ "$fake_removed_containers" == "orphaned-container" ]]
fake_container_output=""

SMOKE_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bash -n "$SMOKE_REPO_ROOT/install.sh"
bash -n "$SMOKE_REPO_ROOT/public/install.sh"

# Validate public/install.sh bootstrapper:
# 1. API endpoint succeeds
# 2. API endpoint failure or non-shebang payload falls back to RAW URL
# 3. Both failing exits cleanly without running invalid code
# 4. Piped stdin with explicit CLI flags succeeds without a TTY
bootstrap_dir="$temp_dir/bootstrap-test"
mkdir -p "$bootstrap_dir/bin"
bootstrap_trace="$bootstrap_dir/trace.log"
cat > "$bootstrap_dir/valid-installer.sh" <<'EOF'
#!/usr/bin/env bash
printf 'RAN:%s\n' "$*"
EOF

export FAKE_CURL_LOG="$bootstrap_trace"
export FAKE_VALID_SCRIPT="$bootstrap_dir/valid-installer.sh"
cat > "$bootstrap_dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
out_file=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o)
      out_file="$2"
      shift 2
      ;;
    -H|--connect-timeout|--max-time)
      shift 2
      ;;
    http://*|https://*)
      url="$1"
      shift
      ;;
    *)
      shift
      ;;
  esac
done
printf '%s\n' "$url" >> "$FAKE_CURL_LOG"
case "${FAKE_CURL_MODE:-api-ok}" in
  api-ok)
    cp "$FAKE_VALID_SCRIPT" "$out_file"
    ;;
  api-fail-raw-ok)
    if [[ "$url" == *api-endpoint* ]]; then
      exit 22
    fi
    cp "$FAKE_VALID_SCRIPT" "$out_file"
    ;;
  api-json-raw-ok)
    if [[ "$url" == *api-endpoint* ]]; then
      printf '{"message":"API rate limit exceeded"}\n' > "$out_file"
    else
      cp "$FAKE_VALID_SCRIPT" "$out_file"
    fi
    ;;
  both-invalid)
    printf '<html>502 Bad Gateway</html>\n' > "$out_file"
    ;;
esac
EOF
chmod +x "$bootstrap_dir/bin/curl"

bootstrap_out="$(
  PATH="$bootstrap_dir/bin:$PATH" \
  YAEMIPASTE_INSTALLER_API_URL="https://example.test/api-endpoint?ref=main" \
  YAEMIPASTE_INSTALLER_RAW_URL="https://example.test/raw-endpoint" \
  FAKE_CURL_MODE="api-ok" \
  bash "$SMOKE_REPO_ROOT/public/install.sh" --action status --yes </dev/null
)"
[[ "$bootstrap_out" == "RAN:--action status --yes" ]]

: > "$bootstrap_trace"
bootstrap_out="$(
  PATH="$bootstrap_dir/bin:$PATH" \
  YAEMIPASTE_INSTALLER_API_URL="https://example.test/api-endpoint?ref=main" \
  YAEMIPASTE_INSTALLER_RAW_URL="https://example.test/raw-endpoint" \
  FAKE_CURL_MODE="api-fail-raw-ok" \
  bash "$SMOKE_REPO_ROOT/public/install.sh" --help </dev/null
)"
[[ "$bootstrap_out" == "RAN:--help" ]]
grep -q "api-endpoint" "$bootstrap_trace"
grep -q "raw-endpoint" "$bootstrap_trace"

: > "$bootstrap_trace"
bootstrap_out="$(
  PATH="$bootstrap_dir/bin:$PATH" \
  YAEMIPASTE_INSTALLER_API_URL="https://example.test/api-endpoint?ref=main" \
  YAEMIPASTE_INSTALLER_RAW_URL="https://example.test/raw-endpoint" \
  FAKE_CURL_MODE="api-json-raw-ok" \
  bash "$SMOKE_REPO_ROOT/public/install.sh" --help </dev/null
)"
[[ "$bootstrap_out" == "RAN:--help" ]]
grep -q "raw-endpoint" "$bootstrap_trace"

if PATH="$bootstrap_dir/bin:$PATH" \
  YAEMIPASTE_INSTALLER_API_URL="https://example.test/api-endpoint?ref=main" \
  YAEMIPASTE_INSTALLER_RAW_URL="https://example.test/raw-endpoint" \
  FAKE_CURL_MODE="both-invalid" \
  bash "$SMOKE_REPO_ROOT/public/install.sh" --help </dev/null >/dev/null 2>&1; then
  printf 'Expected invalid bootstrap payload to fail\n' >&2
  exit 1
fi

# Validate compose_for_uninstall propagates custom COMPOSE_NETWORK_NAME from .env
uninstall_net_dir="$temp_dir/uninstall-net"
mkdir -p "$uninstall_net_dir"
printf 'COMPOSE_PROJECT_NAME=nettest\nCOMPOSE_NETWORK_NAME=custom-qa-net\n' > "$uninstall_net_dir/.env"
printf 'services: {}\n' > "$uninstall_net_dir/docker-compose.yml"
captured_uninstall_env="$temp_dir/captured-uninstall.env"
(
  INSTALL_DIR="$uninstall_net_dir"
  DRY_RUN=0
  COMPOSE_CMD=(docker compose)
  docker() {
    case "${1:-}" in
      compose)
        if [[ "${2:-}" == "--env-file" ]]; then
          cp "$3" "$captured_uninstall_env"
          return 0
        fi
        return 1
        ;;
      ps|volume|network)
        return 0
        ;;
      *)
        return 1
        ;;
    esac
  }
  compose_for_uninstall --remove-orphans
)
grep -q "^COMPOSE_NETWORK_NAME=custom-qa-net$" "$captured_uninstall_env"

# Validate ensure_data_volume_permissions migrates root-owned mountpoints cleanly
# while skipping UI-only split nodes and DRY_RUN runs.
vol_test_dir="$temp_dir/vol-perms"
mkdir -p "$vol_test_dir/auth" "$vol_test_dir/upload"
touch "$vol_test_dir/auth/users.db"
chown_log="$vol_test_dir/chown.log"
compose_stop_log="$vol_test_dir/compose-stop.log"
(
  INSTALL_DIR="$temp_dir/vol-install"
  mkdir -p "$INSTALL_DIR"
  printf 'COMPOSE_PROJECT_NAME=voltest\nDEPLOYMENT_MODE=same\nSPLIT_ROLE=\n' > "$INSTALL_DIR/.env"
  DRY_RUN=0
  docker() {
    case "${1:-}" in
      volume)
        if [[ "${2:-}" == "inspect" ]]; then
          case "${5:-}" in
            voltest_yaemipaste-auth) printf '%s\n' "$vol_test_dir/auth" ;;
            voltest_yaemipaste-upload) printf '%s\n' "$vol_test_dir/upload" ;;
          esac
        fi
        ;;
      ps)
        printf 'fake-api-cid\n'
        ;;
    esac
  }
  compose() {
    printf '%s\n' "$*" >> "$compose_stop_log"
  }
  run() {
    "$@"
  }
  find() {
    printf '%s/users.db\n' "$vol_test_dir/auth"
  }
  chown() {
    printf '%s\n' "$*" >> "$chown_log"
  }
  ensure_data_volume_permissions
)
grep -q "stop paste-api" "$compose_stop_log"
grep -q -- "-R 1000:1000" "$chown_log"
grep -q "$vol_test_dir/auth" "$chown_log"
grep -q "$vol_test_dir/upload" "$chown_log"

: > "$chown_log"
(
  INSTALL_DIR="$temp_dir/vol-install-ui"
  mkdir -p "$INSTALL_DIR"
  printf 'COMPOSE_PROJECT_NAME=voltest\nDEPLOYMENT_MODE=split\nSPLIT_ROLE=ui\n' > "$INSTALL_DIR/.env"
  DRY_RUN=0
  chown() {
    printf '%s\n' "$*" >> "$chown_log"
  }
  ensure_data_volume_permissions
)
[[ ! -s "$chown_log" ]]

printf 'installer smoke tests passed\n'
