#!/usr/bin/env bash
# Prints a cells list for run-sweep.sh: every combination of the given values,
# grouped by series (engine, workers, days, limit, profile) and ascending in
# employees within a series, which is the order run-sweep.sh's skip rule needs.
#
# Usage: make-cells.sh <engine> "<workers...>" "<days...>" "<employees...>" "<seeds...>" [limit] [profile]
#   make-cells.sh cpsat "1 8 32" "7 14 28" "10 25 50 100" "1 2 3" default units
set -euo pipefail
engine=$1 workers_list=$2 days_list=$3 sizes=$4 seeds=$5 limit=${6:-default} profile=${7:-units}
for workers in $workers_list; do
  for days in $days_list; do
    for employees in $sizes; do
      for seed in $seeds; do
        echo "$engine $workers $employees $days $seed $limit $profile"
      done
    done
  done
done
