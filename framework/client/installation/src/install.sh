#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

server=https://teams.example.com
profile=prod
instance=${ICODE_INSTALL_INSTANCE:-}
root=${ICODE_INSTALL_ROOT:-}
service_manager=auto
migrate_service_manager=false
non_interactive=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --server) server=${2:?}; shift 2 ;;
    --profile) profile=${2:?}; shift 2 ;;
    --instance) instance=${2:?}; shift 2 ;;
    --root) root=${2:?}; shift 2 ;;
    --service-manager) service_manager=${2:?}; shift 2 ;;
    --migrate-service-manager) migrate_service_manager=true; shift ;;
    --non-interactive) non_interactive=true; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
export ICODE_PROFILE="$profile"
case "$profile" in
  prod) profile_suffix=; core_port=45831; daemon_port=45832; ui_port=45833; app_name='iCode Teams'; bundle_id=ai.icode-teams.desktop ;;
  test) profile_suffix=-test; core_port=46831; daemon_port=46832; ui_port=46833; app_name='iCode Teams Test'; bundle_id=ai.icode-teams.desktop.test ;;
  *) echo 'profile must be prod or test' >&2; exit 2 ;;
esac
os=$(uname -s)
arch=$(uname -m)
case "$os-$arch" in
  Darwin-arm64|Darwin-x86_64)
    if [ "$arch" = x86_64 ]; then platform=darwin-x64; else platform=darwin-arm64; fi
    management_scope=user; service_dir="$HOME/Library/LaunchAgents"; command_dir="$HOME/.local/bin" ;;
  Linux-x86_64|Linux-aarch64|Linux-arm64)
    if [ "$arch" = x86_64 ]; then platform=linux-x64; else platform=linux-arm64; fi
    if [ "$(id -u)" -eq 0 ]; then management_scope=system; service_dir=/etc/systemd/system; command_dir=/usr/local/bin
    else management_scope=user; service_dir="$HOME/.config/systemd/user"; command_dir="$HOME/.local/bin"; fi ;;
  *) echo "unsupported platform: $os-$arch" >&2; exit 2 ;;
esac

default_root="$HOME/.icode-teams$profile_suffix"
home_root=$(cd "$HOME" && pwd -P)
checked_root() (
  candidate=$1
  case "$candidate" in /*) ;; *) echo 'install root must be absolute' >&2; exit 2 ;; esac
  clean_path=$(printf '%s' "$candidate" | LC_ALL=C tr -d '[:cntrl:]')
  [ "$clean_path" = "$candidate" ] || { echo 'invalid install root' >&2; exit 2; }
  if [ -e "$candidate" ] || [ -L "$candidate" ]; then
    candidate=$(cd "$candidate" && pwd -P) || exit 2
  fi
  case "$candidate" in /|"$home_root") echo "refusing unsafe install root: $candidate" >&2; exit 2 ;; esac
  printf '%s\n' "$candidate"
)

managed_command() {
  if [ "$profile" = test ] && [ "$1" = main ]; then
    printf '%s/icode-teams-main\n' "$command_dir"
  else
    printf '%s/icode-teams%s%s\n' "$command_dir" "$profile_suffix" "${1:+-$1}"
  fi
}

read_managed_root() (
  launcher=$1
  [ -e "$launcher" ] || [ -L "$launcher" ] || exit 0
  [ -f "$launcher" ] && [ ! -L "$launcher" ] || { echo "invalid client launcher: $launcher" >&2; exit 2; }
  [ -r "$launcher" ] || { echo "cannot read client launcher (permission denied): $launcher" >&2; exit 2; }
  encoded=$(sed -n '2s/^# icode-teams-management://p' "$launcher")
  [ -n "$encoded" ] || { echo "command belongs to another installation: $launcher" >&2; exit 2; }
  if [ "$os" = Darwin ]; then
    metadata=$(printf '%s' "$encoded" | base64 -D) || exit 2
  else
    metadata=$(printf '%s' "$encoded" | base64 -d) || exit 2
  fi
  prefix='{"root":"'
  suffix='","profile":"'"$profile"'"}'
  case "$metadata" in "$prefix"*"$suffix") ;; *) echo "invalid installation marker: $launcher" >&2; exit 2 ;; esac
  escaped=${metadata#"$prefix"}
  escaped=${escaped%"$suffix"}
  installed=$(printf '%s' "$escaped" | sed 's/\\\(["\\]\)/\1/g')
  roundtrip=$(printf '%s' "$installed" | sed 's/["\\]/\\&/g')
  [ "$roundtrip" = "$escaped" ] && [ "$(checked_root "$installed")" = "$installed" ] || { echo "installation marker does not match local state: $launcher" >&2; exit 2; }
  binding="$installed/state/client-management.json"
  root_missing=false
  binding_missing=false
  if [ ! -e "$installed" ] && [ ! -L "$installed" ]; then
    root_missing=true
  else
    [ -d "$installed" ] && [ ! -L "$installed" ] || { echo "install root must be a directory, not a link: $installed" >&2; exit 2; }
    if [ -e "$installed/state" ] || [ -L "$installed/state" ]; then
      [ -d "$installed/state" ] && [ ! -L "$installed/state" ] || { echo "invalid stored installation state directory: $installed/state" >&2; exit 2; }
      [ -r "$installed/state" ] && [ -x "$installed/state" ] || { echo "cannot access installation state directory (permission denied): $installed/state" >&2; exit 2; }
    fi
    if [ ! -e "$binding" ] && [ ! -L "$binding" ]; then
      binding_missing=true
    fi
  fi
  if [ "$root_missing" = true ] || [ "$binding_missing" = true ]; then
    if [ "$root_missing" = true ]; then
      missing_detail="installation directory '$installed' does not exist"
    else
      missing_detail="installation binding '$binding' is missing"
    fi
    cleanup_hint="Run uninstall.sh --root \"$installed\" --profile $profile --force --purge (or remove '$launcher' after stopping leftover processes) and retry."
    if [ "$non_interactive" = true ] || [ -n "${CI:-}" ] || [ ! -t 2 ] || ! ( : </dev/tty ) 2>/dev/null; then
      printf "dangling client launcher '%s' points to '%s', but %s. %s\n" "$launcher" "$installed" "$missing_detail" "$cleanup_hint" >&2
      exit 2
    fi
    printf "\nDetected dangling client launcher: %s\n" "$launcher" >&2
    printf "Recorded installation directory:  %s (%s)\n" "$installed" "$missing_detail" >&2
    printf "Cleanup hint: %s\n" "$cleanup_hint" >&2
    while :; do
      printf '[C] Remove stale launcher and continue fresh install    [Q] Cancel: ' >&2
      IFS= read -r choice </dev/tty || exit 2
      case "$choice" in
        c|C)
          rm -f "$launcher"
          printf 'Removed stale launcher: %s\n' "$launcher" >&2
          exit 0 ;;
        q|Q)
          printf "dangling client launcher '%s' was not cleaned; installation cancelled.\n" "$launcher" >&2
          exit 2 ;;
      esac
    done
  fi
  [ -f "$binding" ] && [ ! -L "$binding" ] || { echo "invalid stored installation binding: $binding" >&2; exit 2; }
  [ -r "$binding" ] || { echo "cannot read installation binding (permission denied): $binding" >&2; exit 2; }
  grep -Fq -e "\"root\":\"$escaped\"" -e "\"root\": \"$escaped\"" "$binding" &&
    grep -Fq -e "\"profile\":\"$profile\"" -e "\"profile\": \"$profile\"" "$binding" ||
    { echo "installation marker does not match local state: $launcher (recorded root='$installed')" >&2; exit 2; }
  printf '%s\n' "$installed"
)

if [ -z "$instance" ] && [ -n "$root" ] && [ -f "$root/state/client.env" ]; then
  instance=$(sed -n 's/^ICODE_INSTALL_INSTANCE=//p' "$root/state/client.env")
fi
if [ -n "$instance" ]; then
  printf '%s\n' "$instance" | LC_ALL=C grep -Eq '^[a-z][a-z0-9-]{0,31}$' || { echo 'invalid installation instance' >&2; exit 2; }
fi
command_path=$(managed_command "$instance")
installed_root=$(read_managed_root "$command_path")
if [ -z "$installed_root" ] && [ "$profile" = test ] && [ "$instance" = main ]; then
  installed_root=$(read_managed_root "$command_dir/icode-teams-test-main")
fi
if [ -n "$installed_root" ] && [ -n "$root" ] && [ "$(checked_root "$root")" != "$installed_root" ]; then
  printf 'This client is already installed at %s. Reinstall using that directory.\n' "$installed_root" >&2
  exit 2
fi
if [ -z "$root" ]; then
  if [ -n "$instance" ] && [ -z "$installed_root" ]; then
    echo 'named instance requires --root or ICODE_INSTALL_ROOT' >&2; exit 2
  fi
  root=${installed_root:-"$default_root"}
  if [ "$non_interactive" = false ] && [ -z "${CI:-}" ] && [ -t 2 ] && ( : </dev/tty ) 2>/dev/null; then
    while :; do
      printf '\nInstallation directory  %s\n' "$root" >&2
      if [ -n "$installed_root" ] || [ -f "$root/state/client.env" ]; then
        printf '[Enter] Reinstall    [Q] Cancel: ' >&2
      else
        printf '[Enter] Install    [M] Change directory    [Q] Cancel: ' >&2
      fi
      IFS= read -r answer </dev/tty || exit 2
      case "$answer" in
        '') break ;;
        q|Q) echo 'Installation cancelled.' >&2; exit 0 ;;
        m|M)
          if [ -n "$installed_root" ] || [ -f "$root/state/client.env" ]; then continue; fi
          printf 'New installation directory: ' >&2
          IFS= read -r requested </dev/tty || exit 2
          if [ -n "$requested" ] && selected=$(checked_root "$requested"); then root=$selected; fi ;;
      esac
    done
  fi
fi
root=$(checked_root "$root")
if [ -n "$instance" ] && [ -f "$root/state/client.env" ]; then
  stored_instance=$(sed -n 's/^ICODE_INSTALL_INSTANCE=//p' "$root/state/client.env")
  [ "$instance" = "$stored_instance" ] || { echo 'installation instance differs from stored ownership' >&2; exit 2; }
fi
if [ -z "$instance" ] && [ -f "$root/state/client.env" ]; then instance=$(sed -n 's/^ICODE_INSTALL_INSTANCE=//p' "$root/state/client.env"); fi
if [ -n "$instance" ]; then
  printf '%s\n' "$instance" | LC_ALL=C grep -Eq '^[a-z][a-z0-9-]{0,31}$' || { echo 'invalid installation instance' >&2; exit 2; }
  app_name="$app_name ($instance)"
  if [ "$os" = Darwin ]; then bundle_id="$bundle_id.$instance"; fi
  ICODE_INSTALL_INSTANCE=$instance
  export ICODE_INSTALL_INSTANCE
fi
if [ -f "$root/state/client.env" ]; then
  if port_line=$(sed -n '/^ICODE_CORE_PORT=/p' "$root/state/client.env") && [ -n "$port_line" ]; then
    core_port=${port_line#*=}
  elif [ -n "$instance" ]; then echo 'named installation is missing its bound ports' >&2; exit 2; fi
  if port_line=$(sed -n '/^ICODE_DAEMON_PORT=/p' "$root/state/client.env") && [ -n "$port_line" ]; then
    daemon_port=${port_line#*=}
  elif [ -n "$instance" ]; then echo 'named installation is missing its bound ports' >&2; exit 2; fi
  if port_line=$(sed -n '/^ICODE_UI_PORT=/p' "$root/state/client.env") && [ -n "$port_line" ]; then
    ui_port=${port_line#*=}
  elif [ -n "$instance" ]; then echo 'named installation is missing its bound ports' >&2; exit 2; fi
  [ -z "${ICODE_CORE_PORT:-}" ] || [ "$ICODE_CORE_PORT" = "$core_port" ] || { echo 'installation core port differs from stored ownership' >&2; exit 2; }
  [ -z "${ICODE_DAEMON_PORT:-}" ] || [ "$ICODE_DAEMON_PORT" = "$daemon_port" ] || { echo 'installation daemon port differs from stored ownership' >&2; exit 2; }
  [ -z "${ICODE_UI_PORT:-}" ] || [ "$ICODE_UI_PORT" = "$ui_port" ] || { echo 'installation UI port differs from stored ownership' >&2; exit 2; }
elif [ -n "$instance" ]; then
  core_port=${ICODE_CORE_PORT:?named instance requires ICODE_CORE_PORT}
  daemon_port=${ICODE_DAEMON_PORT:?named instance requires ICODE_DAEMON_PORT}
  ui_port=${ICODE_UI_PORT:?named instance requires ICODE_UI_PORT}
fi
for port in "$core_port" "$daemon_port" "$ui_port"; do
  case "$port" in ''|*[!0-9]*) echo 'invalid installation port' >&2; exit 2 ;; esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || { echo 'invalid installation port' >&2; exit 2; }
done
[ "$core_port" != "$daemon_port" ] && [ "$core_port" != "$ui_port" ] && [ "$daemon_port" != "$ui_port" ] || { echo 'installation ports must be distinct' >&2; exit 2; }
command_path=$(managed_command "$instance")
mkdir -p "$root"
root=$(checked_root "$root")
printf '[install] Installation directory: %s\n' "$root" >&2
trace_enabled=false
trace_failures=0
trace_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }
trace_at() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }
trace_record() {
  [ "$trace_enabled" = true ] || return 0
  if ! trace_now=$(trace_at); then
    trace_failures=$((trace_failures + 1)); printf '[trace] native clock unavailable; evidence is incomplete\n' >&2; return 0
  fi
  if [ "$1" = span ]; then trace_record_id=$trace_span; trace_parent=${trace_upstream_parent:+,\"parentSpanId\":\"$trace_upstream_parent\"}; trace_record_start=$trace_started
  else trace_record_id=$(trace_hex 8); trace_parent=",\"parentSpanId\":\"$trace_span\""; trace_record_start=$trace_now; fi
  trace_error=
  if [ "$3" = error ]; then trace_error=',"error":{"type":"InstallerFailure","message":"native client operation failed"}'; fi
  if ! printf '{"kind":"%s","operationId":"%s","traceId":"%s","spanId":"%s"%s,"name":"%s","componentId":"installer","nodeId":"local","version":"bootstrap","startedAt":"%s","endedAt":"%s","status":"%s"%s,"attributes":%s}\n' \
    "$1" "$trace_id" "$trace_id" "$trace_record_id" "$trace_parent" "$2" "$trace_record_start" "$trace_now" "$3" "$trace_error" "$4" >&7; then
    trace_failures=$((trace_failures + 1))
    printf '[trace] native journal write failed (failures=%s)\n' "$trace_failures" >&2
  fi
}
trace_begin() {
  trace_name=$1
  trace_target=unknown
  trace_id=
  trace_upstream_parent=
  case "${ICODE_INSTALL_TRACEPARENT:-}" in
    00-[a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9]-[a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9]-[a-f0-9][a-f0-9])
      trace_id=$(printf '%s' "$ICODE_INSTALL_TRACEPARENT" | cut -d- -f2)
      trace_upstream_parent=$(printf '%s' "$ICODE_INSTALL_TRACEPARENT" | cut -d- -f3)
      ;;
  esac
  trace_id=${trace_id:-$(trace_hex 16)}
  trace_span=$(trace_hex 8)
  if ! printf '%s:%s\n' "$trace_id" "$trace_span" | LC_ALL=C grep -Eq '^[a-f0-9]{32}:[a-f0-9]{16}$'; then
    printf '[trace] native identity unavailable; evidence is incomplete\n' >&2; return 0
  fi
  if ! trace_started=$(trace_at); then printf '[trace] native clock unavailable; evidence is incomplete\n' >&2; return 0; fi
  trace_directory="$root/logs/operations"
  if (umask 077; mkdir -p "$trace_directory" && set -C && : > "$trace_directory/$trace_id.ndjson") && exec 7>>"$trace_directory/$trace_id.ndjson"; then
    trace_enabled=true
    if trace_files=$(ls -1t "$trace_directory"); then
      printf '%s\n' "$trace_files" | LC_ALL=C grep -E '^[a-f0-9]{32}\.ndjson$' | awk 'NR > 64' | while IFS= read -r trace_old; do
        [ "$trace_old" = "$trace_id.ndjson" ] || rm -f "$trace_directory/$trace_old" || printf '[trace] native journal retention failed\n' >&2
      done
    else printf '[trace] native journal retention listing failed\n' >&2; fi
    ICODE_INSTALL_TRACEPARENT="00-$trace_id-$trace_span-01"
    export ICODE_INSTALL_TRACEPARENT
    trace_record event operation.started ok "{\"name\":\"$trace_name\",\"profile\":\"$profile\"}"
  else
    printf '[trace] native journal unavailable; operation evidence is incomplete\n' >&2
  fi
}
trace_event() { trace_record event "$1" ok "{\"profile\":\"$profile\",\"targetVersion\":\"$trace_target\"}"; }
trace_end() {
  if [ "$1" -eq 0 ]; then trace_terminal=operation.completed; trace_status=ok
  else trace_terminal=operation.failed; trace_status=error; fi
  trace_record event "$trace_terminal" "$trace_status" "{\"name\":\"$trace_name\",\"profile\":\"$profile\",\"exitCode\":$1}"
  trace_record span "$trace_name" "$trace_status" "{\"profile\":\"$profile\",\"exitCode\":$1}"
}

trace_begin client.install
progress_pid=
progress_stage='Check installation prerequisites and recover pending transaction'
progress_stop() {
  if [ -n "$progress_pid" ]; then
    kill -USR1 "$progress_pid" 2>/dev/null || :
    wait "$progress_pid" 2>/dev/null || :
    progress_pid=
  fi
}
progress_start() {
  progress_stop
  progress_stage=$1
  printf '[install] %s\n' "$progress_stage" >&2
  progress_ready=false
  trap 'progress_ready=true' USR2
  (
    sleeper=
    stop_requested=false
    trap 'stop_requested=true; [ -z "$sleeper" ] || kill -KILL "$sleeper" 2>/dev/null || :' USR1 TERM INT HUP
    kill -USR2 "$$"
    started=$(date +%s)
    while [ "$stop_requested" = false ]; do
      sleep 15 & sleeper=$!
      if [ "$stop_requested" = false ]; then
        wait "$sleeper" || { status=$?; [ "$stop_requested" = true ] || exit "$status"; }
      fi
      if [ "$stop_requested" = true ]; then
        kill -KILL "$sleeper" 2>/dev/null || :
        wait "$sleeper" 2>/dev/null || :
        exit 0
      fi
      sleeper=
      printf '[install] %s: still running (elapsed %ss)\n' "$progress_stage" "$(($(date +%s) - started))" >&2
    done
  ) 7>&- 8>&- 9>&- &
  progress_pid=$!
  while [ "$progress_ready" = false ]; do sleep 0.01; done
  trap - USR2
}

tmp=
cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  progress_stop
  [ -z "$tmp" ] || rm -rf "$tmp"
  trace_end "$status"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
command -v curl >/dev/null && command -v tar >/dev/null || { echo 'curl and tar are required' >&2; exit 2; }
case "$service_manager" in
  auto)
    if [ "$migrate_service_manager" = true ] || [ ! -e "$root/state/client-management.json" ]; then service_manager=node
    fi ;;
  native|node) ;;
  *) echo 'invalid service manager' >&2; exit 2 ;;
esac
[ "$migrate_service_manager" != true ] || [ "$service_manager" = node ] || { echo 'service-manager migration requires a Node target' >&2; exit 2; }
check_fresh_install_ports() {
  occupied=
  for spec in "core:$core_port" "daemon:$daemon_port" "ui:$ui_port"; do
    role=${spec%%:*}
    port=${spec#*:}
    listening=false
    owner_info=
    if command -v ss >/dev/null 2>&1; then
      ss_out=$(ss -ltnpH "( sport = :$port )" 2>/dev/null || :)
      if [ -n "$ss_out" ]; then
        listening=true
        owner_info=$(printf '%s\n' "$ss_out" | sed -n 's/.*users:((\([^)]*\)).*/\1/p' | head -n 1 | tr -d '"')
      fi
    elif command -v lsof >/dev/null 2>&1; then
      lsof_out=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -F pc 2>/dev/null || :)
      if [ -n "$lsof_out" ]; then
        listening=true
        lsof_pid=$(printf '%s\n' "$lsof_out" | sed -n 's/^p//p' | head -n 1)
        lsof_cmd=$(printf '%s\n' "$lsof_out" | sed -n 's/^c//p' | head -n 1)
        if [ -n "$lsof_pid" ] && [ -n "$lsof_cmd" ]; then owner_info="pid=$lsof_pid, $lsof_cmd"
        elif [ -n "$lsof_pid" ]; then owner_info="pid=$lsof_pid"; fi
      fi
    elif [ -r /proc/net/tcp ]; then
      port_hex=$(printf '%04X' "$port")
      if awk -v p=":$port_hex" 'NR>1 && $4=="0A" && substr($2, length($2)-4)==p { found=1 } END { exit !found }' /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
        listening=true
      fi
    fi
    if [ "$listening" = true ]; then
      entry="$role:$port (${owner_info:-owner unavailable})"
      occupied=${occupied:+$occupied, }$entry
    fi
  done
  if [ -n "$occupied" ]; then
    printf 'fresh installation target ports are already in use: %s. Stop the occupying process(es) (or run uninstall.sh --force if left over from a deleted installation) and retry.\n' "$occupied" >&2
    exit 1
  fi
}

if [ ! -e "$root/state/client-management.json" ] && [ ! -e "$root/state/client.env" ]; then
  check_fresh_install_ports
fi
server=${server%/}
progress_start 'Get installation plan'
release=$(curl -fsSL "$server/api/bootstrap/install-plan.json?platform=$platform&transport=1")
tmp=$(mktemp -d "$root/icode-base-download.XXXXXX")
printf '%s' "$release" > "$tmp/install-plan.json"
progress_start 'Download and verify client base and artifacts'
transport_index=0
for item in app node; do
  transport_index=$((transport_index + 1))
  progress_start "Base transport $transport_index/2: $item"
  metadata=$(printf '%s' "$release" | sed -n "s|.*\"$item\":{\([^}]*\)}.*|\1|p")
  if [ "$item" = app ]; then
    app_archive=$(printf '%s' "$metadata" | sed -n 's|.*"fileName":"\([^"]*\)".*|\1|p')
    case "$platform:$app_archive" in
      linux-x64:app.tar.gz|linux-arm64:app.tar.gz) app_format=tar ;;
      *:app.zip)
        if { [ "$platform" = linux-x64 ] || [ "$platform" = linux-arm64 ]; } && [ "$service_manager" = node ]; then
          echo 'node service manager requires a Linux tar bootstrap' >&2; exit 2
        fi
        command -v unzip >/dev/null || { echo 'unzip is required for this ZIP bootstrap' >&2; exit 2; }
        app_format=zip ;;
      *) echo 'invalid application bootstrap archive' >&2; exit 2 ;;
    esac
    file=$app_archive
  else file=runtime.tar.gz; fi
  digest=$(printf '%s' "$metadata" | sed -n 's|.*"sha256":"\([a-f0-9]*\)".*|\1|p')
  url=$(printf '%s' "$metadata" | sed -n 's|.*"url":"\([^" ]*\)".*|\1|p')
  size=$(printf '%s' "$metadata" | sed -n 's|.*"size":\([0-9]*\).*|\1|p')
  echo "$digest" | grep -Eq '^[a-f0-9]{64}$' && [ -n "$url" ] && [ -n "$size" ] || { echo "invalid bootstrap transport: $file" >&2; exit 1; }
  curl -fsSL "$url" -o "$tmp/$file"
  if command -v sha256sum >/dev/null; then actual=$(sha256sum "$tmp/$file" | awk '{print $1}'); else actual=$(shasum -a 256 "$tmp/$file" | awk '{print $1}'); fi
  [ "$actual" = "$digest" ] && [ "$(wc -c < "$tmp/$file" | tr -d ' ')" = "$size" ] || { echo "manifest checksum failed: $file" >&2; exit 1; }
done

validate_transport_archive() {
  archive=$1; format=$2
  if [ "$format" = zip ]; then
    unzip -Z -1 "$archive" > "$tmp/archive-names"
    unzip -Z -l "$archive" > "$tmp/archive-types"
  else
    tar -tf "$archive" > "$tmp/archive-names"
    tar -tvf "$archive" > "$tmp/archive-types"
  fi
  LC_ALL=C awk -v format="$format" '
    function fail() { failed=1; exit 1 }
    function key(name) { sub(/\/$/, "", name); return name }
    function safe(name) { return name != "" && name !~ /[[:space:]\\:]/ && name !~ /^\// && name !~ /(^|\/)\.\.?($|\/)/ && name !~ /\/\// }
    NR==FNR {
      if (!safe($0)) fail()
      name=key($0)
      if (name in names) fail()
      names[name]=1; count++; next
    }
    /^[-dl]/ {
      kind=substr($0,1,1); name=key($NF)
      if (kind=="l") {
        if (format!="tar" || $(NF-1)!="->") fail()
        name=key($(NF-2)); links[name]=$NF
      }
      if (!(name in names) || name in kinds) fail()
      kinds[name]=kind; seen++
    }
    END {
      if (failed || count==0 || count!=seen) exit 1
      for (name in names) {
        parent=name
        while (sub(/\/[^\/]+$/, "", parent)) if (parent in kinds && kinds[parent]!="d") exit 1
      }
      for (name in links) {
        target=links[name]
        if (target=="" || target ~ /^\// || target ~ /[[:space:]\\:]/) exit 1
        n=split(name, parts, "/"); depth=n-1; root=parts[1]
        lengthTarget=split(target, segments, "/")
        for (i=1;i<=lengthTarget;i++) {
          part=segments[i]
          if (part=="" || part==".") continue
          if (part=="..") { if (depth<=1) exit 1; depth-- }
          else parts[++depth]=part
        }
        resolved=parts[1]
        for(i=2;i<=depth;i++) resolved=resolved "/" parts[i]
        if(parts[1]!=root || kinds[resolved]!="-") exit 1
        parent=resolved
        while(sub(/\/[^\/]+$/, "", parent)) if(parent in kinds && kinds[parent]!="d") exit 1
      }
    }
  ' "$tmp/archive-names" "$tmp/archive-types" || { echo "unsafe bootstrap archive structure: $format" >&2; return 1; }
  trace_event client.install.archive.preflight
}
validate_transport_archive "$tmp/$app_archive" "$app_format"
validate_transport_archive "$tmp/runtime.tar.gz" tar

mkdir "$tmp/app" "$tmp/runtime" "$tmp/runtime-ready"
if [ "$app_format" = tar ]; then tar -xzf "$tmp/$app_archive" -C "$tmp/app"
else unzip -q "$tmp/$app_archive" -d "$tmp/app"; fi
tar -xzf "$tmp/runtime.tar.gz" -C "$tmp/runtime"
set -- "$tmp/runtime"/*
[ "$#" -eq 1 ] && [ -d "$1" ] || { echo 'invalid runtime archive layout' >&2; exit 1; }
cp -R "$1"/. "$tmp/runtime-ready/"
for entry in daemon/index.js core/index.js ui/server.js ui/app.js ui/style.css deploy/component-runner.js deploy/bootstrap-client.js deploy/client-install.js deploy/plugin-worker.js deploy/posix-start.sh deploy/posix-desktop.sh cli/index.js deploy/management-install.js deploy/client-desktop.js; do
  [ -f "$tmp/app/dist/$entry" ] || { echo "missing bootstrap entry: $entry" >&2; exit 1; }
done
[ -f "$tmp/runtime-ready/bin/node" ] || { echo 'missing bootstrap runtime' >&2; exit 1; }
chmod +x "$tmp/app/dist/deploy/posix-start.sh" "$tmp/app/dist/deploy/posix-desktop.sh" "$tmp/runtime-ready/bin/node"
"$tmp/runtime-ready/bin/node" --version >/dev/null
if [ "$service_manager" = auto ]; then
  service_manager=$("$tmp/runtime-ready/bin/node" -e 'const binding=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(binding.serviceManager!==undefined&&binding.serviceManager!=="node") throw new Error("invalid installed service manager"); console.log(binding.serviceManager??"native")' "$root/state/client-management.json")
fi
if { [ "$platform" = linux-x64 ] || [ "$platform" = linux-arm64 ]; } && [ "$service_manager" = node ] && [ "$app_format" != tar ]; then
  echo 'node service manager requires a Linux tar bootstrap' >&2; exit 2
fi
trace_event client.install.transport.verified


ICODE_CORE_PORT=$core_port ICODE_DAEMON_PORT=$daemon_port ICODE_UI_PORT=$ui_port
export ICODE_CORE_PORT ICODE_DAEMON_PORT ICODE_UI_PORT
binding=$("$tmp/runtime-ready/bin/node" --input-type=module -e 'const [root,profile,scope,owner,serviceDirectory,commandPath,instance,serviceManager]=process.argv.slice(1); console.log(Buffer.from(JSON.stringify({schemaVersion:1,root,profile,platform:process.platform,scope,owner,serviceDirectory,commandPath,...(instance?{instance}:{}),...(serviceManager==="node"?{serviceManager}:{})})).toString("base64"))' "$root" "$profile" "$management_scope" "$(id -u)" "$service_dir" "$command_path" "$instance" "$service_manager")
progress_start 'Install and verify client'
mkdir -p "$root/logs/bootstrap"
set --
if [ "$migrate_service_manager" = true ]; then set -- migrate-service-manager; fi
if "$tmp/runtime-ready/bin/node" "$tmp/app/dist/deploy/client-install.js" full "$tmp/install-plan.json" "$root" "$server" "$tmp/runtime-ready" "$binding" "$@" 2>"$root/logs/bootstrap/install.log"; then :
else status=$?; cat "$root/logs/bootstrap/install.log" >&2; exit "$status"; fi
progress_stop
printf '[install] Installation complete\n' >&2
printf 'Installation directory: %s\n' "$root"
echo "$app_name installed: http://127.0.0.1:$ui_port"
