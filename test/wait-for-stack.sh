#!/bin/sh
# Wait for the test cozy-stack to be ready, then create the test OAuth client.
# Bounded so a broken stack fails fast with its logs instead of hanging the job.
#
# Runs setup.sh in the container of docker-compose.yml, which writes .env.test
# through the volume mount.
#
# The container is restarted a bounded number of times when it stops: a boot
# race between CouchDB and cozy-stack (409 conflict on the global db init)
# crashes the stack fatally, and a second start on a settled CouchDB succeeds.
set -u

max_attempts=60
pause=5
max_restarts=3

attempts=0
restarts=0

fail() {
  echo "cozy-stack not ready after $((attempts * pause))s, last logs:" >&2
  docker logs --tail 100 twake-desktop-stack >&2 || true
  exit 1
}

until docker exec twake-desktop-stack /twake-desktop/test/setup.sh; do
  attempts=$((attempts + 1))
  [ "$attempts" -ge "$max_attempts" ] && fail
  if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^twake-desktop-stack$'; then
    restarts=$((restarts + 1))
    [ "$restarts" -ge "$max_restarts" ] && fail
    echo "cozy-stack container stopped, restarting ($restarts/$max_restarts)..."
    docker start twake-desktop-stack || fail
  fi
  echo "Waiting for cozy-stack to be running..."
  sleep "$pause"
done
