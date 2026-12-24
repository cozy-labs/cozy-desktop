#!/bin/bash
# PROBE: show the slow moments of CouchDB and the errors of a job.
echo "=== health ($(grep -c couch= /tmp/health.log) slow checks)"
tail -n 150 /tmp/health.log
echo "=== couchdb"
grep -vE ' (200|201|202|304|404|409|412) ok ' /tmp/couchdb.log | cut -c1-300 | tail -n 80
echo "=== stack"
grep 'level=error' /tmp/stack.log | grep -v '(404)' | cut -c1-300 | tail -n 30
