const crypto = require('crypto');
const fs = require('fs');

// SHA-256 of easytier-core extracted from the pinned v2.6.4 release ZIPs.
const coreHashes = {
  arm64: '6478a522b8637e2bd2ad3adad66ed04a71b35f832bd9889bffaf1863262f6ddf',
  x64: 'ddf95a012599e424a632105fc3dc87d15c0a2daaf30a20b71aa95c8f896f9a2f',
};
const digest = data => crypto.createHash('sha256').update(data).digest('hex');

// AppleScript quotes each argument. The privileged shell receives no network
// secret, user-supplied script or executable path to run. Verify private copies
// again after authorization, since the source directory is user-writable.
const supervisor = `
set -eu
umask 077
work=$(/usr/bin/mktemp -d /private/tmp/InnerBridge-TUN.XXXXXXXX)
pid=
cleanup() {
  if [ -n "$pid" ]; then
    kill -TERM "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
  fi
  /bin/rm -f "$work/core" "$work/config.toml"
  /bin/rmdir "$work" || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cd "$work"
[ -d "$5" ] || exit 1
/usr/bin/sudo -n -u "#$8" /bin/cat "$1" > core
/usr/bin/sudo -n -u "#$8" /bin/cat "$2" > config.toml
check() {
  actual=$(/usr/bin/shasum -a 256 "$1")
  [ "$actual" = "$2  $1" ] || { echo 'SHA-256 mismatch' >&2; exit 1; }
}
check core "$3"
check config.toml "$4"
/bin/chmod 700 core
[ -d "$5" ] || exit 1
./core --config-file "$work/config.toml" --rpc-portal "127.0.0.1:$6" --disable-env-parsing </dev/null >/dev/null 2>&1 &
pid=$!
while [ -d "$5" ] && kill -0 "$7" 2>/dev/null; do
  if ! kill -0 "$pid" 2>/dev/null; then pid=; exit 1; fi
  /bin/sleep 1
done
`;

const authorize = `on run argv
  set cmd to "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=/var/root /bin/sh -c"
  repeat with arg in argv
    set cmd to cmd & " " & quoted form of (contents of arg)
  end repeat
  do shell script cmd with administrator privileges
end run`;

async function macTunArgs({ coreBin, configPath, arch, toml, lease, rpcPort }) {
  const hash = coreHashes[arch];
  if (!hash || digest(await fs.promises.readFile(coreBin)) !== hash) {
    throw new Error('EasyTier 核心 SHA-256 不匹配，请重新校验下载或导入官方 ZIP');
  }
  return ['-e', authorize, supervisor, 'innerbridge-tun', coreBin, configPath,
    hash, digest(toml), lease, String(rpcPort), String(process.pid), String(process.getuid())];
}

module.exports = { macTunArgs };
