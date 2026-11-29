#!/usr/bin/env bash
# Push a record commit, retrying when another job pushed to main first (3 Nov: buffer-load lost a record to post-due this way).
for i in 1 2 3 4 5; do
  git pull --rebase -q && git push -q && exit 0
  echo "push attempt $i rejected; retrying"; sleep $((i * 4))
done
echo "PROBLEM: could not push after 5 attempts"; exit 1
