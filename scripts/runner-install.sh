#!/usr/bin/env bash
set -euo pipefail

package_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
install_root="$HOME/corepilot-runner"
port=4327
rpc_address=
non_interactive=0
replace_service=0

while (($#)); do
  case "$1" in
    --root) install_root=${2:?missing installation directory}; shift 2 ;;
    --port) port=${2:?missing port}; shift 2 ;;
    --rpc-address) rpc_address=${2:?missing RPC address}; shift 2 ;;
    --non-interactive) non_interactive=1; shift ;;
    --replace-inactive-service) replace_service=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

for command in systemctl openssl curl sha256sum; do
  command -v "$command" >/dev/null || { echo "Required command missing: $command" >&2; exit 1; }
done
[[ "$install_root" == /* && "$install_root" =~ ^/[a-zA-Z0-9_./-]+$ ]] || { echo 'Installation path must be an absolute path without spaces.' >&2; exit 1; }
[[ "$port" =~ ^[0-9]+$ ]] && ((port > 0 && port < 65536)) || { echo 'Invalid port.' >&2; exit 1; }
systemctl --user show-environment >/dev/null || { echo 'User systemd is unavailable. Start a user session and retry.' >&2; exit 1; }

config="$install_root/config/runner.conf"
secret="$install_root/config/runner.env"
unit="$HOME/.config/systemd/user/corepilot-runner.service"
if [[ -f "$config" || -f "$secret" ]]; then
  if [[ -f "$config" && -f "$secret" && -d "$install_root/current/app" && -d "$install_root/current/node" ]]; then
    fingerprint() {
      (cd "$1" && find app node -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
    }
    if [[ "$(fingerprint "$package_root")" == "$(fingerprint "$install_root/current")" ]]; then
      echo 'CorePilot Runner is already installed. Existing configuration and database were retained.'
      systemctl --user is-active corepilot-runner.service
      exit $?
    fi
  fi
  echo 'Existing installation found. Keep its configuration and stop its service before upgrading.' >&2
  exit 1
fi
if systemctl --user is-active --quiet corepilot-runner.service; then
  echo 'A corepilot-runner user service is already running.' >&2
  exit 1
fi
if [[ -e "$unit" ]] && ((!replace_service)); then
  echo "User service already exists: $unit" >&2
  exit 1
fi
if [[ -e "$install_root/current" || -e "$install_root/state/runner-current.sqlite" ]]; then
  echo 'Existing Runner release or database found. Use a new installation directory.' >&2
  exit 1
fi

if [[ -z "$rpc_address" ]]; then
  if ((non_interactive)) || [[ ! -t 0 ]]; then
    echo 'Provide the RPC URL reachable from the CorePilot control server with --rpc-address.' >&2
    exit 1
  fi
  read -r -p 'CorePilot 可访问的 Runner RPC 地址（例如 http://服务器IP:4327）: ' rpc_address
fi
url_pattern='^https?://[a-zA-Z0-9._:-]+/?$'
[[ "$rpc_address" =~ $url_pattern ]] || { echo 'Invalid RPC address.' >&2; exit 1; }

mkdir -p "$install_root"/{config,releases,state,workspace,logs,bin}
chmod 700 "$install_root/config"
release=$(mktemp -d "$install_root/releases/runner-XXXXXXXX")
cp -a "$package_root/app" "$package_root/node" "$package_root/bin" "$release/"
chmod +x "$release/node/bin/node" "$release/bin/corepilot-runner"
ln -s "$release" "$install_root/current"

umask 077
token=$(openssl rand -hex 32)
printf 'COREPILOT_RUNNER_TOKEN=%s\n' "$token" > "$secret"
printf 'RPC_ADDRESS=%s\nPORT=%s\n' "$rpc_address" "$port" > "$config"
mkdir -p "$HOME/.config/systemd/user"
cat > "$unit" <<EOF
[Unit]
Description=CorePilot Runner
After=network.target

[Service]
Type=simple
EnvironmentFile=$secret
ExecStart=$install_root/current/bin/corepilot-runner --host 0.0.0.0 --port $port --db $install_root/state/runner-current.sqlite --workspace-root $install_root/workspace --resource-enforcement required
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now corepilot-runner.service >/dev/null
for attempt in {1..30}; do
  if curl --silent --fail -H "Authorization: Bearer $token" "http://127.0.0.1:$port/health" >/dev/null; then
    break
  fi
  sleep 1
done
if ! curl --silent --fail -H "Authorization: Bearer $token" "http://127.0.0.1:$port/health" >/dev/null; then
  echo 'Runner failed its local health check. Inspect systemctl --user status corepilot-runner.' >&2
  exit 1
fi

echo 'CorePilot Runner 安装成功。'
echo "Runner RPC 地址：$rpc_address"
if ((non_interactive)); then
  echo "Token 已保存至 $secret，请在执行机上查看并填写到 CorePilot。"
else
  echo "Runner Token：$token"
  echo '请在 CorePilot → 维护者 → 执行机器中注册，然后测试连接。'
  read -r -p '复制后按回车关闭。' _
fi
