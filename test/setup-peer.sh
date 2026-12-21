#!/bin/sh
# Prepare a second instance, the peer, to share drives with the test instance.
# Runs next to the stack and prints the environment variables used by the tests.
#
# Can be run again on the same stack.
set -eu

domain=${1:-cozy.localhost:8080}
peer_domain=${2:-peer.localhost:8080}

stack() {
  cozy-stack --admin-host 127.0.0.1 "$@"
}

# A drive's recipient must be a contact of its owner. The clients used by the
# tests have no access to contacts, hence the dedicated short-lived token.
add_recipient() { # owner's domain, recipient's domain
  contacts_token=$(stack instances token-cli "$1" io.cozy.contacts)
  # The stack defaults to https for addresses without a scheme.
  status=$(curl -s -o /dev/null -w '%{http_code}' -X PUT \
    -H "Authorization: Bearer $contacts_token" \
    -H 'Content-Type: application/json' \
    --data '{
      "fullname": "Drive recipient",
      "email": [{ "address": "recipient@example.test", "primary": true }],
      "cozy": [{ "url": "http://'"$2"'", "primary": true }]
    }' \
    "http://$1/data/io.cozy.contacts/desktop-tests-recipient")
  case "$status" in
    200 | 409) ;; # 409: created by a previous run
    *)
      echo "could not add $2 to the contacts of $1 (status $status)" >&2
      return 1
      ;;
  esac
}

if ! stack instances show "$peer_domain" >/dev/null 2>&1; then
  stack instances add --passphrase cozy --email peer@example.test \
    --public-name Peer "$peer_domain" >&2
fi

add_recipient "$domain" "$peer_domain"
add_recipient "$peer_domain" "$domain"

peer_client_id=$(stack instances client-oauth "$peer_domain" \
  http://localhost/ test github.com/cozy-labs/cozy-desktop)
peer_token=$(stack instances token-oauth "$peer_domain" "$peer_client_id" \
  io.cozy.files)

echo "COZY_PEER_URL=http://$peer_domain"
echo "COZY_PEER_STACK_TOKEN=$peer_token"
