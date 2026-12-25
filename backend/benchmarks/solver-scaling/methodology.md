# Solver-scaling benchmark: methodology

How every number in `solver-scaling.csv` is produced. The harness is three
files in this directory:

| File | Role |
|---|---|
| `generator.ts` | Seeded, scalable instance generator (`generateScalingInstance`). |
| `run.ts` | One measurement: generate, run one engine, validate, append one CSV row. |
| `probe.py` | Python-side timers, injected without changing what the solver does. |
| `run-sweep.sh` | Runs a list of cells, one fresh process per run, with a hard timeout. |

## What one run is

One run is one engine call on one instance: one department's planning period,
which is what one `optimize()` call is in production.

- **`cpsat`** calls `ScheduleOptimizer.optimize(problem)` exactly as
  `AutoScheduleService` does, with no config argument, so the time limit, the
  watchdog (`OPTIMIZATION_TIMEOUT`) and the greedy fallback are production's
  defaults. A long-limit run passes `{ timeLimitSeconds: <limit> }` and raises
  the watchdog to `2 × limit + 600 s` so that it measures the solver rather
  than the watchdog. The number of CP-SAT search workers is set through
  `OPTIMIZATION_SEARCH_WORKERS`, which the script reads.
- **`greedy`** calls `ScheduleOptimizer.generateGreedySchedule(problem)`, which
  is what `AutoScheduleService` calls when `OPTIMIZATION_ENGINE=greedy`.

Every run is a fresh `node` process (`run-sweep.sh` starts one per cell), so a
process-wide peak (RSS) and V8's JIT state belong to that run alone.

**Note on time limits across commits.** On commits where `--time-limit` is the
search limit, the solver gets the full limit *after* building the model. On
commits where it is the total budget (build included, after the solver-bridge
hardening), the solver gets what is left. `search_limit_s` records the limit
CP-SAT was actually given, read from the solver parameters.

## Instances

`generateScalingInstance({ employees, days, seed, profile })`, seeded per run
with `instanceSeed(seed, employees × 1000 + days)` (mulberry32, shared with the
test generator), so a row is reproduced from its `employees`, `days`, `seed`
and `profile` columns alone.

- Units of ~25 people; each unit has an early (06–14), late (14–22) and night
  (22–06, overnight) shift row every day. Shift rows therefore scale with
  headcount: `shifts = 3 × round(employees / 25) × days`.
- `min_staff` per row is proportional to the unit's headcount (0.19 / 0.16 /
  0.10 seats per head for early / late / night, ~75 % of contracted capacity),
  `max_staff = min_staff + max(1, round(0.25 × min_staff))`.
- `units` profile (default): a shift requires its unit's skill; 30 % of staff
  are cross-trained on a neighbouring unit; nights require proficiency ≥ 2.
  `dense` profile: no skill requirements, everyone eligible for every shift —
  the worst case for model size.
- Per employee: weekly cap from {24, 32, 36, 40, 40} h, daily cap from
  {8, 10, 12} h, max 5–6 consecutive days, ~6 % scattered unavailable days plus
  a 3–7 day holiday block for 10 %, and for 30 % one or two early shifts on the
  days before the period (external work; never over-committing by itself).
- Problem-wide minimum rest of 11 h; one `apart` pairing in 20 % of units and
  one `requires` (trainee) pairing in 10 %; a third of staff state a
  preference (avoid nights or prefer earlies).

`seats` is the sum of `min_staff`; `filled` counts, per shift, at most
`min_staff` assignees, so `coverage_pct = 100 × filled / seats` never exceeds
100 even when the solver staffs above the minimum.

## Clocks and timings

Two clocks are used:

- **`performance.now()`** (Node, monotonic) and **`time.perf_counter()`**
  (Python, monotonic) for every *duration measured within one process*.
- **Wall-clock epoch** (`Date.now()` in Node, `time.time()` in Python) only for
  the *hand-offs between the two processes*, which no single monotonic clock
  spans. Both read the same system clock on the same machine; resolution is
  1 ms on the Node side.

| Column | Measured as | Includes / excludes |
|---|---|---|
| `generate_s` | `performance.now()` around the generator | Not part of `total_wall_s`. |
| `total_wall_s` | `performance.now()` around the one `optimize()` / `generateGreedySchedule()` call | Everything the caller waits for: validation, serialisation, Python start, build, search, extraction, output, parsing, and — on a degraded run — the greedy fallback. Excludes generation and the benchmark's own validation. |
| `node_pre_spawn_s` | epoch: call start → `child_process.spawn` invoked | Input validation and object copying in `optimize()`. |
| `node_stringify_s` | epoch: `spawn` → first `stdin.write` call | `JSON.stringify(problem)` (the argument is built after `spawn` returns). |
| `py_startup_s` | epoch: `spawn` → first line of `probe.py` | Process creation and interpreter start-up. |
| `py_import_s` | `perf_counter`: probe start → script module loaded | Loading `schedule_optimizer.py`, which imports OR-Tools. |
| `py_json_load_s` | `perf_counter` around the script's `json.load(stdin)` | Reading and parsing the input, including waiting for Node to finish writing it. |
| `build_s` | `perf_counter` around `build_model()` | Variables, every hard constraint, objective, magnitude check. |
| `search_s` | `perf_counter` around `CpSolver.Solve()` | CP-SAT presolve and search, i.e. what the time limit bounds. |
| `solver_wall_s` | `CpSolver.WallTime()` | CP-SAT's own view of the same interval. |
| `py_extract_s` | `solve()` method minus `search_s` | Reading the solution and coverage statistics. |
| `py_json_dump_s` | `perf_counter` around the script's `json.dump(result, stdout)` | Serialising and writing the output (blocked by the pipe if Node reads slowly). |
| `py_exit_to_close_s` | epoch: probe records exit → Node's `close` event | Interpreter teardown and pipe drain. |
| `node_post_s` | epoch: `close` → call returns | `JSON.parse` of the output and result mapping in Node. |
| `first_solution_s` | `WallTime()` at the first solution callback | Time to first feasible solution, from the start of `Solve()`. |
| `validate_s` | `performance.now()` around `findConstraintViolations` | The benchmark's correctness check; not part of `total_wall_s`. |

The Python columns are empty for greedy runs and for any run where the probe
could not write its record (the process was killed). Phases that do not apply
are empty, never zero.

**How the Python side is observed without changing it.** `run.ts` writes a
`python3` shim into a temporary directory first on `PATH`; the shim execs the
real interpreter on `probe.py`, which loads the unmodified script and runs its
own `main()`. The probe wraps existing methods with timers and attaches a
solution callback to `Solve()`; it changes no solver parameter, argument or
byte of stdout. The solution callback is attached in every run, so its (small)
cost is uniform across the sweep. The Node side wraps `child_process.spawn`
to time the hand-offs and count bytes in each direction (`input_json_bytes`,
`output_json_bytes`).

## Memory

- `py_peak_rss_mb`: `getrusage(RUSAGE_SELF).ru_maxrss` read when the script
  exits — the kernel's high-water mark of resident memory for the whole Python
  process, CP-SAT's worker threads included (threads share the address space).
  It is read before the probe touches the model proto for the
  `model_variables` / `model_constraints` counts, so those reads cannot inflate
  it. `py_build_peak_rss_mb` is the same mark read at the end of
  `build_model()`.
- `node_peak_rss_mb`: `process.resourceUsage().maxRSS`, read after the run —
  the Node process's high-water mark, which includes the generated instance and
  module loading. `node_rss_before_mb` is `process.memoryUsage().rss` just
  before the engine call, so the engine's own share is the difference.

Both are kernel-maintained peaks, not samples, so no short spike is missed.
The Node process runs with `--max-old-space-size=16384` (`NODE_HEAP_MB`).

## Status and failures

`status` is the solver status returned by `optimize()` (`OPTIMAL`, `FEASIBLE`),
`DEGRADED` when it returned the greedy fallback (`reason` carries why: watchdog,
no solution within the limit, solver error), `CRASH` when the call threw, and
`GREEDY` for greedy runs. `objective`, `best_bound` and `rel_gap =
|objective − bound| / |objective|` come from CP-SAT.

A run whose process dies (out of memory, uncaught error, the per-run
`RUN_TIMEOUT` hard cap) writes no CSV row; `run-sweep.sh` records it in
`failures.csv` with the exit code and the first error line. When every run of
a size fails, larger sizes of the same series (engine, workers, horizon, limit,
profile) are recorded there as `skipped` rather than run.

`violations` is the number of hard-constraint violations
`findConstraintViolations` (the canonical validator) finds in the returned
schedule. It must be 0; any other value is an engine defect, and the instance,
schedule and first 200 violations are saved to `instances/<label>.json`.

## Repetitions and warm-up

- Three seeds (1, 2, 3) per cell: different instances of the same size, not
  repeats of one instance, so the spread reflects instance variation as well
  as run-to-run noise. CP-SAT with more than one worker is non-deterministic,
  so a repeat of the same instance would differ too.
- Each sweep starts with one unrecorded warm-up run (10 employees, 7 days,
  CP-SAT), so the first recorded run does not pay cold file-system caches for
  `node_modules` and the OR-Tools libraries. No per-run warm-up: each run is a
  fresh process by design, and a planner's run is too.

## Environment

Each row records the CPU model, the CPUs online and the CPUs this process may
run on (`os.availableParallelism()`, which honours the scheduler's CPU set),
total RAM and the job's cgroup memory limit, the kernel, the Node and OR-Tools
versions. Runs execute inside the project's toolchain container (Node 22,
Python venv with OR-Tools); `lscpu.txt`, `free.txt` and `uname.txt` from each
job are kept with the results. A job is given as many CPUs as the CP-SAT run
uses workers, so workers never share a core with another run.
