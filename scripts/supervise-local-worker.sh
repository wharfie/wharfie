#!/bin/sh
# Reference parent for one packaged worker, launched once per operator session.
# The outer service manager must leave this parent stopped when it exits.
set -u
umask 077

case $# in
  3) ;;
  *) exit 78 ;;
esac
app=$1
mode=$2
profile=$3
case "$app" in /*) ;; *) exit 78 ;; esac
case "$profile" in /*) ;; *) exit 78 ;; esac
case "$mode" in --enroll-supervisor|--supervised) ;; *) exit 78 ;; esac

stopping=false
child=
drain() {
  stopping=true
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null || :
  fi
}
trap drain INT TERM

# One bounded recovery for a killed child. Never turn an absent/invalid proof
# into enrollment. In particular, 78 always reaches the outer manager intact.
for attempt in first replacement; do
  if "$stopping"; then exit 0; fi
  "$app" wharfie worker "$mode" "$profile" </dev/null &
  child=$!
  if "$stopping"; then drain; fi
  wait "$child"
  status=$?
  if "$stopping"; then
    # A caught signal may have interrupted wait before the worker drained.
    trap '' INT TERM
    wait "$child" 2>/dev/null
    drained=$?
    if [ "$drained" != 127 ]; then status=$drained; fi
    exit "$status"
  fi
  child=
  if [ "$status" != 137 ]; then exit "$status"; fi
  if [ "$attempt" = replacement ]; then
    echo 'recovery-required: Replacement killed. Use coordinator inspect --json.' >&2
    exit 78
  fi
  mode=--supervised
done
