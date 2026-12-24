#!/bin/bash
# PROBE: run CouchDB and cozy-stack in WSL, as root, from the repository.
# Started by start_wsl_stack.ps1. $1 is the binary of cozy-stack, which can
# still be under construction: it is ready once "$1.ready" exists.
set -u
export DEBIAN_FRONTEND=noninteractive
binary=$1
couchdb_url=http://admin:password@127.0.0.1:5984

step() { echo "WSL [${SECONDS}s] $*"; }
fail() {
  step "FAILED $*"
  tail -n 40 /tmp/couchdb-install.log /tmp/couchdb.log /tmp/stack.log 2>/dev/null
  exit 1
}

. /etc/os-release
step "$PRETTY_NAME"
echo "127.0.0.1 cozy.localhost peer.localhost" >>/etc/hosts

curl -fsSL --retry 5 https://couchdb.apache.org/repo/keys.asc |
  gpg --dearmor >/usr/share/keyrings/couchdb.gpg || fail "no CouchDB key"
echo "deb [signed-by=/usr/share/keyrings/couchdb.gpg] https://apache.jfrog.io/artifactory/couchdb-deb/ $VERSION_CODENAME main" \
  >/etc/apt/sources.list.d/couchdb.list
echo "couchdb couchdb/mode select none" | debconf-set-selections

# Refreshing the lists of Ubuntu is slow, and only needed when they are stale
apt-get update -qq -o Dir::Etc::sourcelist=sources.list.d/couchdb.list \
  -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0
step "CouchDB repository read"
if ! apt-get install -y -qq couchdb >/tmp/couchdb-install.log 2>&1 &&
  [ ! -x /opt/couchdb/bin/couchdb ]; then
  step "second try with fresh lists"
  apt-get update -qq
  apt-get install -y -qq couchdb >>/tmp/couchdb-install.log 2>&1
fi
[ -x /opt/couchdb/bin/couchdb ] || fail "CouchDB not installed"
step "CouchDB $(dpkg-query -W -f '${Version}' couchdb) installed"

printf '[couchdb]\nsingle_node=true\n[admins]\nadmin = password\n' \
  >/opt/couchdb/etc/local.d/ci.ini
/opt/couchdb/bin/couchdb >/tmp/couchdb.log 2>&1 &
for _ in $(seq 60); do
  curl -fs "$couchdb_url/_up" >/dev/null && break
  sleep 1
done
curl -fs "$couchdb_url/_up" || fail "CouchDB does not answer"
curl -s -X PUT "$couchdb_url/_users"
curl -s -X PUT "$couchdb_url/_replicator"
step "CouchDB ready"

for _ in $(seq 900); do
  [ -e "$binary.ready" ] && break
  sleep 1
done
[ -e "$binary.ready" ] || fail "no cozy-stack binary"
install -m 755 "$binary" /usr/local/bin/cozy-stack || fail "binary not copied"
step "cozy-stack copied"

ready=
for start in 1 2 3; do
  cozy-stack serve --allow-root --couchdb-url "$couchdb_url/" \
    --fs-url mem://desktop >/tmp/stack.log 2>&1 &
  stack=$!
  for _ in $(seq 60); do
    curl -fs http://127.0.0.1:8080/version >/dev/null && ready=1 && break
    kill -0 "$stack" 2>/dev/null || break
    sleep 1
  done
  [ -n "$ready" ] && break
  step "cozy-stack stopped or silent (start $start)"
  kill "$stack" 2>/dev/null
done
[ -n "$ready" ] || fail "cozy-stack does not start"
step "cozy-stack ready"

cozy-stack --admin-host 127.0.0.1 instances add --context-name dev \
  --email dev@cozy.io --public-name "Jane Doe" --passphrase cozy \
  cozy.localhost:8080 || fail "instance not created"
./test/setup.sh || fail "setup.sh"
step "READY"

# This process holds CouchDB and the stack
wait "$stack"
step "cozy-stack stopped"
