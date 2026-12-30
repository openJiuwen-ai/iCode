#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

root=
profile=
instance=${ICODE_INSTALL_INSTANCE:-}
purge=false
force=false
detached=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) root=${2:?}; shift 2 ;;
    --profile) profile=${2:?}; shift 2 ;;
    --instance) instance=${2:?}; shift 2 ;;
    --purge) purge=true; shift ;;
    --force) force=true; shift ;;
    --detached) detached=true; shift ;;
    *) echo 'usage: uninstall.sh [--profile prod|test] [--instance NAME] [--root PATH] [--purge] [--force]' >&2; exit 2 ;;
  esac
done

normalize_abs_path() (
  candidate=$1
  case "$candidate" in /*) ;; *) echo 'install root must be absolute' >&2; exit 2 ;; esac
  clean_path=$(printf '%s' "$candidate" | LC_ALL=C tr -d '[:cntrl:]')
  [ "$clean_path" = "$candidate" ] || { echo 'invalid install root' >&2; exit 2; }
  while [ "$candidate" != '/' ]; do
    case "$candidate" in
      */) candidate=${candidate%/} ;;
      *) break ;;
    esac
  done
  case "$candidate" in
    */..|*/../*|*/.|*/./*) echo "invalid install root: $candidate" >&2; exit 2 ;;
  esac
  printf '%s\n' "$candidate"
)

path_is_under() {
  case "$1" in
    "$2"|"$2"/*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ -z "$root" ]; then
  script_dir=$(cd "$(dirname "$0")" && pwd -P)
  if [ -d "$script_dir/state" ] || [ -f "$script_dir/uninstall.sh" ]; then root=$script_dir; fi
fi
root=${root:-${ICODE_INSTALL_ROOT:-}}
[ -n "$root" ] || { if [ "$profile" = test ]; then root="$HOME/.icode-teams-test"; else root="$HOME/.icode-teams"; fi; }
case "$root" in /*) ;; *) echo 'install root must be absolute' >&2; exit 2 ;; esac
home_root=$(cd "$HOME" && pwd -P)
root_exists=true
if [ -d "$root" ] && [ ! -L "$root" ]; then
  root=$(cd "$root" && pwd -P)
elif [ -e "$root" ] || [ -L "$root" ]; then
  echo "install root must be an existing directory, not a link: $root" >&2
  exit 2
else
  root=$(normalize_abs_path "$root")
  root_exists=false
fi
case "$root" in /|"$home_root") echo "refusing unsafe install root: $root" >&2; exit 2 ;; esac

if [ "$detached" = false ]; then
  cwd_real=$(pwd -P)
  script_real=
  if [ -f "$0" ]; then
    script_dir_real=$(cd "$(dirname "$0")" && pwd -P)
    script_real="$script_dir_real/$(basename "$0")"
  fi
  if [ -n "$script_real" ] && path_is_under "$script_real" "$root"; then
    detach_tmp="${TMPDIR:-/tmp}"
    temp_script=$(mktemp "$detach_tmp/icode-teams-uninstall.XXXXXX")
    cp "$script_real" "$temp_script"
    cd "$detach_tmp"
    set -- --detached --root "$root"
    if [ -n "$profile" ]; then set -- "$@" --profile "$profile"; fi
    if [ -n "$instance" ]; then set -- "$@" --instance "$instance"; fi
    if [ "$purge" = true ]; then set -- "$@" --purge; fi
    if [ "$force" = true ]; then set -- "$@" --force; fi
    status=0
    sh "$temp_script" "$@" || status=$?
    rm -f "$temp_script"
    exit "$status"
  elif path_is_under "$cwd_real" "$root"; then
    cd "${TMPDIR:-/tmp}"
  fi
fi

if [ -z "$profile" ] && [ "$root_exists" = true ] && [ -r "$root/state/client.env" ]; then
  profile=$(sed -n 's/^ICODE_PROFILE=//p' "$root/state/client.env")
fi
profile=${profile:-prod}
case "$profile" in
  prod) profile_suffix=; app_name='iCode Teams'; default_root="$home_root/.icode-teams" ;;
  test) profile_suffix=-test; app_name='iCode Teams Test'; default_root="$home_root/.icode-teams-test" ;;
  *) echo 'profile must be prod or test' >&2; exit 2 ;;
esac
stored_instance=
if [ "$root_exists" = true ] && [ -f "$root/state/client.env" ]; then
  stored_instance=$(sed -n 's/^ICODE_INSTALL_INSTANCE=//p' "$root/state/client.env")
fi
if [ -n "$instance" ] && [ -n "$stored_instance" ] && [ "$instance" != "$stored_instance" ]; then
  echo 'installation instance does not match stored ownership' >&2
  exit 2
fi
instance=${instance:-$stored_instance}
if [ "$root_exists" = true ] && [ ! -f "$root/state/client.env" ] && [ -z "$instance" ] && [ "$root" != "$default_root" ] && [ "$force" = false ]; then
  echo 'partial installation cleanup requires --instance ownership' >&2
  exit 2
fi
if [ -n "$instance" ]; then
  printf '%s\n' "$instance" | LC_ALL=C grep -Eq '^[a-z][a-z0-9-]{0,31}$' || { echo 'invalid installation instance' >&2; exit 2; }
  profile_suffix="$profile_suffix-$instance"
  app_name="$app_name ($instance)"
  ICODE_INSTALL_INSTANCE=$instance
  export ICODE_INSTALL_INSTANCE
fi

os_name=$(uname -s)
if [ "$os_name" = Darwin ]; then
  command_dir="$HOME/.local/bin"
elif [ "$(id -u)" -eq 0 ]; then
  command_dir=/usr/local/bin
else
  command_dir="$HOME/.local/bin"
fi

managed_command_path() {
  if [ "$profile" = test ] && [ "$instance" = main ]; then
    printf '%s/icode-teams-main\n' "$command_dir"
  else
    printf '%s/icode-teams%s\n' "$command_dir" "$profile_suffix"
  fi
}

stop_posix_owned_processes_force() {
  uid=$(id -u)
  protected=" $$ "
  cur=$$
  while [ -n "$cur" ] && [ "$cur" -gt 1 ]; do
    parent=$(ps -o ppid= -p "$cur" 2>/dev/null | tr -d ' ' || :)
    [ -n "$parent" ] && [ "$parent" != "$cur" ] || break
    protected="${protected}${parent} "
    cur=$parent
  done
  round=0
  while [ "$round" -lt 5 ]; do
    round=$((round + 1))
    matches=$(ps -u "$uid" -o pid=,ppid=,stat=,args= 2>/dev/null | awk -v root="$root" -v prot="$protected" -v self="$$" '
      function is_before(ch) { return ch == "" || ch ~ /[[:space:]"'\''=({,;]/ }
      function is_after(ch) { return ch == "" || ch ~ /[\/"'\''[:space:],}\]);]/ }
      {
        pid=$1; ppid=$2; st=$3
        parent[pid] = ppid
        if (substr(st, 1, 1) == "Z") next
        if (pid == self || ppid == self || index(prot, " " pid " ") > 0) next
        sub(/^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+[^[:space:]]+[[:space:]]+/, "")
        lines[pid] = $0
        pids[++n] = pid
      }
      END {
        for (i = 1; i <= n; i++) {
          pid = pids[i]
          c = parent[pid]; skip = 0
          for (d = 0; d < 16 && c > 1; d++) {
            if (c == self) { skip = 1; break }
            c = parent[c]
          }
          if (skip) continue
          line = lines[pid]
          pos = 1; found = 0; rlen = length(root)
          while ((idx = index(substr(line, pos), root)) > 0) {
            abs = pos + idx - 1
            before = (abs > 1) ? substr(line, abs - 1, 1) : ""
            after = substr(line, abs + rlen, 1)
            if (is_before(before) && is_after(after)) { found = 1; break }
            pos = abs + 1
          }
          if (found) {
            prio = (line ~ /(user-supervisor\.js|process-runner|posix-start\.sh|posix-desktop\.sh)/) ? "1" : "0"
            print prio, pid
          }
        }
      }
    ')
    [ -n "$matches" ] || return 0
    printf '%s\n' "$matches" | while IFS=' ' read -r prio pid; do
      if [ "$prio" = 1 ]; then kill -TERM "$pid" 2>/dev/null || :; fi
    done
    sleep 0.2
    printf '%s\n' "$matches" | while IFS=' ' read -r prio pid; do
      kill -TERM "$pid" 2>/dev/null || :
    done
    sleep 0.3
    printf '%s\n' "$matches" | while IFS=' ' read -r prio pid; do
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || :
      fi
    done
    sleep 0.2
    still=$(ps -u "$uid" -o pid=,ppid=,stat=,args= 2>/dev/null | awk -v root="$root" -v prot="$protected" -v self="$$" '
      function is_before(ch) { return ch == "" || ch ~ /[[:space:]"'\''=({,;]/ }
      function is_after(ch) { return ch == "" || ch ~ /[\/"'\''[:space:],}\]);]/ }
      {
        pid=$1; ppid=$2; st=$3
        parent[pid] = ppid
        if (substr(st, 1, 1) == "Z") next
        if (pid == self || ppid == self || index(prot, " " pid " ") > 0) next
        sub(/^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+[^[:space:]]+[[:space:]]+/, "")
        lines[pid] = $0
        pids[++n] = pid
      }
      END {
        for (i = 1; i <= n; i++) {
          pid = pids[i]
          c = parent[pid]; skip = 0
          for (d = 0; d < 16 && c > 1; d++) {
            if (c == self) { skip = 1; break }
            c = parent[c]
          }
          if (skip) continue
          line = lines[pid]
          pos = 1; rlen = length(root)
          while ((idx = index(substr(line, pos), root)) > 0) {
            abs = pos + idx - 1
            if (is_before((abs > 1) ? substr(line, abs - 1, 1) : "") && is_after(substr(line, abs + rlen, 1))) { print pid; break }
            pos = abs + 1
          }
        }
      }
    ')
    [ -n "$still" ] || return 0
  done
  printf "force uninstall could not stop processes owned by '%s': %s\n" "$root" "$(printf '%s' "$still" | tr '\n' ' ')" >&2
  exit 1
}

remove_posix_owned_launcher_force() {
  for dir in "$HOME/.local/bin" /usr/local/bin; do
    [ -d "$dir" ] || continue
    if [ "$profile" = test ] && [ "$instance" = main ]; then
      candidates="$dir/icode-teams-main $dir/icode-teams-test-main"
    else
      candidates="$dir/icode-teams$profile_suffix"
    fi
    for candidate in $candidates; do
      [ -f "$candidate" ] && [ ! -L "$candidate" ] || continue
      encoded=$(sed -n '2s/^# icode-teams-management://p' "$candidate")
      [ -n "$encoded" ] || continue
      if [ "$os_name" = Darwin ]; then
        metadata=$(printf '%s' "$encoded" | base64 -D 2>/dev/null || :)
      else
        metadata=$(printf '%s' "$encoded" | base64 -d 2>/dev/null || :)
      fi
      prefix='{"root":"'
      suffix='","profile":"'"$profile"'"}'
      case "$metadata" in "$prefix"*"$suffix") ;; *) continue ;; esac
      escaped=${metadata#"$prefix"}
      escaped=${escaped%"$suffix"}
      decoded_root=$(printf '%s' "$escaped" | sed 's/\\\(["\\]\)/\1/g')
      if [ "$decoded_root" = "$root" ]; then
        rm -f "$candidate"
      fi
    done
  done
}

force_uninstall_posix() {
  stop_posix_owned_processes_force
  if [ "$os_name" = Darwin ]; then
    for name in daemon gateway client core ui; do
      label="ai.icode-teams$profile_suffix.$name"
      plist="$HOME/Library/LaunchAgents/$label.plist"
      if [ -f "$plist" ] && grep -Fq "$root" "$plist"; then
        launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || :
        rm -f "$plist"
      fi
    done
    if [ -d "$HOME/Applications/$app_name.app" ] && [ -f "$HOME/Applications/$app_name.app/Contents/Resources/install-root" ] &&
      [ "$(cat "$HOME/Applications/$app_name.app/Contents/Resources/install-root")" = "$root" ]; then
      rm -rf "$HOME/Applications/$app_name.app"
    fi
  else
    if [ "$(id -u)" -eq 0 ]; then
      units=/etc/systemd/system; systemctl_cmd=systemctl
    else
      units="$HOME/.config/systemd/user"; systemctl_cmd='systemctl --user'
    fi
    removed_unit=false
    for name in daemon gateway client core ui; do
      unit="icode-teams$profile_suffix-$name.service"
      unit_file="$units/$unit"
      if [ -f "$unit_file" ] && grep -Fq "$root" "$unit_file"; then
        $systemctl_cmd disable --now "$unit" 2>/dev/null || :
        rm -f "$unit_file"
        removed_unit=true
      fi
    done
    if [ "$removed_unit" = true ]; then
      $systemctl_cmd daemon-reload 2>/dev/null || :
    fi
  fi
  remove_posix_owned_launcher_force
  if [ "$root_exists" = true ] && [ -d "$root" ]; then
    if [ "$purge" = true ]; then
      find "$root" -mindepth 1 -maxdepth 1 ! -name chrys -exec rm -rf -- {} +
      echo 'iCode Teams force-uninstalled; Teams data purged. Chrys retained if present.'
    else
      rm -rf "$root/app" "$root/runtime" "$root/electron" "$root/desktop" "$root/base-previous"
      rm -f "$root/uninstall.sh"
      echo 'iCode Teams force-uninstalled; state, device identity, plugin data and Core/plugin caches retained.'
    fi
  else
    printf "iCode Teams force-uninstalled; leftover processes, services and launchers for '%s' were cleaned.\n" "$root"
  fi
}

damage_reason=
if [ "$root_exists" = false ]; then
  damage_reason="installation root does not exist: $root"
elif [ -f "$root/state/client-management.json" ]; then
  if [ ! -x "$root/runtime/bin/node" ]; then
    damage_reason="installed Node runtime is missing or not executable: $root/runtime/bin/node"
  elif [ ! -f "$root/app/dist/deploy/platform-command.js" ]; then
    damage_reason="installed platform dispatcher is missing: $root/app/dist/deploy/platform-command.js"
  fi
fi

if [ -n "$damage_reason" ] && [ "$force" = false ]; then
  hint="Re-run with --force$(if [ "$purge" = true ]; then printf ' --purge'; fi) to perform OS-native cleanup for '$root'."
  if [ -n "${CI:-}" ] || [ ! -t 2 ] || ! ( : </dev/tty ) 2>/dev/null; then
    printf "installation is incomplete or damaged (%s). %s\n" "$damage_reason" "$hint" >&2
    exit 1
  fi
  printf "\nInstallation is incomplete or damaged: %s\n" "$damage_reason" >&2
  printf "%s\n" "$hint" >&2
  printf '[F] Force OS-native cleanup now    [Q] Cancel: ' >&2
  IFS= read -r confirm </dev/tty || exit 1
  case "$confirm" in
    f|F) force=true ;;
    *) printf "installation is incomplete or damaged (%s). Uninstall cancelled.\n" "$damage_reason" >&2; exit 1 ;;
  esac
fi

if [ "$force" = true ]; then
  force_uninstall_posix
  exit 0
fi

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

trace_begin client.uninstall
trap 'trace_exit_status=$?; trace_end "$trace_exit_status"; exit "$trace_exit_status"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

management_lock="$root/client-management.lock"
exec 9>"$management_lock"
if [ "$(uname -s)" = Darwin ]; then lockf -t 0 9; else flock --nonblock 9; fi
service_manager=native
if [ -f "$root/state/client-management.json" ]; then
  notify_outcome=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js notify-uninstall "$root" "$profile" "$([ "$purge" = true ] && echo purge || echo retain)") || notify_outcome=failed
  if [ "$notify_outcome" = failed ]; then echo 'server uninstall notification could not be completed' >&2; fi
  trace_record event client.uninstall.server.notified ok "{\"profile\":\"$profile\",\"purge\":$purge,\"outcome\":\"$notify_outcome\"}"
  ICODE_INSTALLER_SHA256=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer --pin) || {
    echo 'could not select installer version; if the installation is damaged, re-run with --force' >&2
    exit 1
  }
  export ICODE_INSTALLER_SHA256
  service_manager=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js service-manager "$root" "$profile")
  "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js stop "$root" "$profile"
fi

if [ "$service_manager" = node ]; then
  "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js shutdown-supervisor "$root" "$profile"
elif [ "$(uname -s)" = Darwin ]; then
  jobs=$(launchctl list)
  for name in gateway client core ui daemon; do
    label="ai.icode-teams$profile_suffix.$name"
    if printf '%s\n' "$jobs" | awk -v label="$label" '$3 == label { found=1 } END { exit !found }'; then
      launchctl bootout "gui/$(id -u)/$label"
      attempt=0
      while launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; do
        attempt=$((attempt + 1)); [ "$attempt" -lt 50 ] || { echo "service did not stop: $label" >&2; exit 1; }
        sleep 0.1
      done
    fi
  done
  for name in daemon gateway client core ui; do rm -f "$HOME/Library/LaunchAgents/ai.icode-teams$profile_suffix.$name.plist"; done
else
  if [ "$(id -u)" -eq 0 ]; then
    units=/etc/systemd/system; systemctl_cmd=systemctl
  else
    units="$HOME/.config/systemd/user"; systemctl_cmd='systemctl --user'
  fi
  installed_units=$($systemctl_cmd list-unit-files --no-legend --no-pager "icode-teams$profile_suffix-*.service")
  for name in gateway client core ui daemon; do
    unit="icode-teams$profile_suffix-$name.service"
    if printf '%s\n' "$installed_units" | awk -v unit="$unit" '$1 == unit { found=1 } END { exit !found }'; then
      $systemctl_cmd disable --now "$unit"
    fi
  done
  for name in daemon gateway client core ui; do rm -f "$units/icode-teams$profile_suffix-$name.service"; done
  $systemctl_cmd daemon-reload
fi
if [ -f "$root/state/client-management.json" ]; then
  "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js uninstall-hooks "$root" "$profile" \
    || { echo 'git Hooks were not cleaned up' >&2; exit 1; }
  trace_event client.uninstall.hooks.cleaned
fi
if [ "$(uname -s)" = Darwin ] && [ -d "$HOME/Applications/$app_name.app" ]; then
  [ "$(cat "$HOME/Applications/$app_name.app/Contents/Resources/install-root")" = "$root" ] || { echo 'desktop entry belongs to another installation' >&2; exit 1; }
  if [ -f "$root/state/client-management.json" ]; then
    "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js unregister-desktop "$root" "$profile"
  fi
  rm -rf "$HOME/Applications/$app_name.app"
fi
trace_event client.uninstall.services.removed
if [ -f "$root/state/client-management.json" ]; then
  "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/management-install.js remove "$root" "$profile"
fi
trace_event client.uninstall.command.removed
if [ "$purge" = true ]; then
  find "$root" -mindepth 1 -maxdepth 1 ! -name chrys -exec rm -rf -- {} +
  echo 'iCode Teams uninstalled; Teams data purged. Chrys retained if present.'
else
  rm -rf "$root/app" "$root/runtime" "$root/electron" "$root/desktop" "$root/base-previous"
  rm -f "$root/uninstall.sh"
  echo 'iCode Teams uninstalled; state, device identity, plugin data and Core/plugin caches retained.'
fi

trace_event client.uninstall.files.removed
