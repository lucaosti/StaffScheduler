/**
 * One solver-scaling measurement: generate an instance, run one engine on it
 * through the production entry point, validate the result, append one CSV row.
 *
 * Usage (from backend/):
 *   npx ts-node --transpile-only benchmarks/solver-scaling/run.ts \
 *     --engine cpsat --workers 8 --employees 500 --days 28 --seed 1 \
 *     --commit <sha> --csv out.csv [--time-limit 600] [--profile dense] \
 *     [--trace-dir traces/] [--instance-dir failures/]
 *
 * WHY ONE RUN PER PROCESS. Peak RSS is a process high-water mark; measuring
 * several runs in one Node process would report the largest so far, not this
 * run's. A fresh process per run also keeps V8's JIT and heap state from one
 * size leaking into the timing of the next. run-sweep.sh loops over cells.
 *
 * WHAT IS MEASURED, AND HOW — see methodology.md next to this file. In short:
 * - `cpsat` calls ScheduleOptimizer.optimize(problem) exactly as
 *   AutoScheduleService does (no config argument unless --time-limit is
 *   given), so the time limit, watchdog and fallback are production's.
 * - `greedy` calls generateGreedySchedule(problem), which is what
 *   AutoScheduleService calls when OPTIMIZATION_ENGINE=greedy.
 * - Python-side phases come from probe.py, injected through a `python3` shim
 *   on PATH; Node-side hand-offs from a wrapper around child_process.spawn.
 *   Neither changes what the engine receives or returns.
 */

import { execFileSync } from 'child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import { join, resolve } from 'path';
import { performance } from 'perf_hooks';
import { generateScalingInstance, seatCount } from './generator';
import { instanceSeed } from '../../src/__tests__/helpers/scheduleGenerator';

type Args = Record<string, string>;

const parseArgs = (argv: string[]): Args => {
  const args: Args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument "${argv[i]}"`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  for (const required of ['engine', 'employees', 'days', 'seed', 'commit', 'csv']) {
    if (args[required] === undefined) throw new Error(`--${required} is required`);
  }
  if (args.engine !== 'greedy' && args.engine !== 'cpsat') throw new Error('--engine must be greedy or cpsat');
  return args;
};

const args = parseArgs(process.argv.slice(2));
const engine = args.engine as 'greedy' | 'cpsat';
const employees = Number(args.employees);
const days = Number(args.days);
const seed = Number(args.seed);
const workers = engine === 'cpsat' ? Number(args.workers ?? 8) : 0;
const timeLimit = args['time-limit'] === undefined ? undefined : Number(args['time-limit']);
const profile = (args.profile ?? 'units') as 'units' | 'dense';

/*
 * Environment, set BEFORE the backend modules are loaded because config reads
 * it at import time:
 * - NODE_ENV=test silences the Winston logger, so console I/O of the
 *   optimizer's progress logging is not part of the measurement;
 * - OPTIMIZATION_SEARCH_WORKERS is read by schedule_optimizer.py;
 * - a requested --time-limit gets a watchdog with ample headroom, so the
 *   long-limit runs measure the solver, not the watchdog. Without
 *   --time-limit nothing is set and production defaults apply.
 */
process.env.NODE_ENV = 'test';
if (engine === 'cpsat') process.env.OPTIMIZATION_SEARCH_WORKERS = String(workers);
if (timeLimit !== undefined) process.env.OPTIMIZATION_TIMEOUT = String((timeLimit * 2 + 600) * 1000);

/* ---- Node <-> Python hand-off marks, recorded by wrapping spawn ---- */

const marks = { spawn: 0, stdinWrite: 0, stdinBytes: 0, stdoutBytes: 0, close: 0 };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const childProcess = require('child_process');
const originalSpawn = childProcess.spawn;
childProcess.spawn = (...spawnArgs: unknown[]) => {
  marks.spawn = Date.now();
  const child = originalSpawn(...spawnArgs);
  // The problem reaches stdin through write() or end(chunk), depending on the
  // commit; both are called with the already-serialised problem, so the gap
  // since spawn is JSON.stringify of the problem.
  const count = (chunk: unknown): void => {
    if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) return;
    if (!marks.stdinWrite) marks.stdinWrite = Date.now();
    marks.stdinBytes += Buffer.byteLength(chunk);
  };
  for (const method of ['write', 'end'] as const) {
    const original = child.stdin[method].bind(child.stdin);
    child.stdin[method] = (chunk?: unknown, ...rest: unknown[]) => {
      count(chunk);
      return original(chunk, ...rest);
    };
  }
  child.stdout.on('data', (data: Buffer) => (marks.stdoutBytes += data.length));
  // Registered before the optimizer's own listener, so this fires first.
  child.on('close', () => (marks.close = Date.now()));
  return child;
};

/* ---- python3 shim that runs the script under probe.py ---- */

const shimDir = mkdtempSync(join(os.tmpdir(), 'solver-scaling-'));
const probeOut = join(shimDir, 'probe.json');
if (engine === 'cpsat') {
  const realPython = execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim();
  const shim = join(shimDir, 'python3');
  writeFileSync(shim, `#!/bin/sh\nexec "${realPython}" "${resolve(__dirname, 'probe.py')}" "$@"\n`);
  chmodSync(shim, 0o755);
  process.env.PATH = `${shimDir}:${process.env.PATH}`;
  process.env.BENCH_PROBE_OUT = probeOut;
}

/* ---- host description (no host names: hardware only) ---- */

const readFirst = (paths: string[]): string | undefined => {
  for (const p of paths) {
    try {
      return readFileSync(p, 'utf8').trim();
    } catch {
      /* try the next one */
    }
  }
  return undefined;
};

const memoryLimitGb = (): string => {
  // cgroup v2, then v1: the memory the job may use, which can be far below
  // the machine's total.
  const raw = readFirst(['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']);
  const bytes = raw === undefined || raw === 'max' ? NaN : Number(raw);
  return Number.isFinite(bytes) && bytes < os.totalmem() ? (bytes / 2 ** 30).toFixed(1) : '';
};

const round = (value: number | undefined, digits = 3): string =>
  value === undefined || !Number.isFinite(value) ? '' : value.toFixed(digits);

const csvCell = (value: unknown): string => {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const main = async (): Promise<void> => {
  // Loaded after the environment above is in place.
  const { ScheduleOptimizer } = await import('../../src/optimization/ScheduleOptimizerORTools');
  const { findConstraintViolations } = await import('../../src/optimization/constraintValidator');

  const startedAt = new Date().toISOString();
  const genStart = performance.now();
  const problem = generateScalingInstance({ employees, days, profile, seed: instanceSeed(seed, employees * 1000 + days) });
  const generateS = (performance.now() - genStart) / 1000;
  const seats = seatCount(problem);
  const nodeRssBefore = process.memoryUsage().rss;

  const optimizer = new ScheduleOptimizer();
  let status: string;
  let reason = '';
  let objective: number | undefined;
  let assignments: Array<{ employeeId: string; shiftId: string }>;
  const runStartEpoch = Date.now();
  const runStart = performance.now();
  try {
    if (engine === 'greedy') {
      assignments = await optimizer.generateGreedySchedule(problem);
      status = 'GREEDY';
    } else {
      const result =
        timeLimit === undefined
          ? await optimizer.optimize(problem)
          : await optimizer.optimize(problem, { timeLimitSeconds: timeLimit });
      assignments = result.assignments;
      objective = result.objectiveValue;
      status = result.status === 'GREEDY_FALLBACK' || result.status === 'ERROR' ? 'DEGRADED' : result.status;
      reason = result.error ?? '';
    }
  } catch (error) {
    assignments = [];
    status = 'CRASH';
    reason = error instanceof Error ? error.message : String(error);
  }
  const totalS = (performance.now() - runStart) / 1000;
  const runEndEpoch = Date.now();

  const validateStart = performance.now();
  const violations = findConstraintViolations(problem, assignments);
  const validateS = (performance.now() - validateStart) / 1000;

  const perShift = new Map<string, number>();
  for (const a of assignments) perShift.set(a.shiftId, (perShift.get(a.shiftId) ?? 0) + 1);
  const filled = problem.shifts.reduce((sum, s) => sum + Math.min(perShift.get(s.id) ?? 0, s.min_staff), 0);

  const probe = existsSync(probeOut) ? JSON.parse(readFileSync(probeOut, 'utf8')) : undefined;
  const epochGap = (from?: number, to?: number): number | undefined =>
    from && to ? (to - from) / 1000 : undefined;
  const pyStartEpoch = probe ? probe.probe_start_epoch * 1000 : undefined;
  const pyExitEpoch = probe ? probe.exit_epoch * 1000 : undefined;
  const solutions: Array<{ t: number; objective: number; bound: number }> = probe?.solutions ?? [];
  const bestBound = probe?.best_bound;
  const gap =
    objective !== undefined && bestBound !== undefined && Math.abs(objective) > 0
      ? Math.abs(objective - bestBound) / Math.abs(objective)
      : undefined;

  const label = `${args.commit}-${engine}-w${workers}-${profile}-e${employees}-d${days}-s${seed}${timeLimit ? `-t${timeLimit}` : ''}`;
  if (violations.length > 0 && args['instance-dir']) {
    mkdirSync(args['instance-dir'], { recursive: true });
    writeFileSync(
      join(args['instance-dir'], `${label}.json`),
      JSON.stringify({ label, problem, assignments, violations: violations.slice(0, 200) })
    );
  }
  if (engine === 'cpsat' && args['trace-dir']) {
    mkdirSync(args['trace-dir'], { recursive: true });
    writeFileSync(join(args['trace-dir'], `${label}.json`), JSON.stringify({ label, probe, status, objective }));
  }

  const MB = 1024; // KiB per MiB: ru_maxrss and resourceUsage().maxRSS are KiB on Linux
  const row: Record<string, unknown> = {
    commit: args.commit,
    engine,
    workers,
    profile,
    employees,
    days,
    shifts: problem.shifts.length,
    seats,
    seed,
    time_limit_s: timeLimit ?? 'default',
    search_limit_s: round(probe?.time_limit_s, 1),
    generate_s: round(generateS),
    input_json_bytes: marks.stdinBytes || '',
    output_json_bytes: marks.stdoutBytes || '',
    node_pre_spawn_s: round(epochGap(runStartEpoch, marks.spawn)),
    node_stringify_s: round(epochGap(marks.spawn, marks.stdinWrite)),
    py_startup_s: round(epochGap(marks.spawn, pyStartEpoch)),
    py_import_s: round(probe?.import_s),
    py_json_load_s: round(probe?.json_load_s),
    build_s: round(probe?.build_s),
    search_s: round(probe?.search_s),
    solver_wall_s: round(probe?.solver_wall_s),
    py_extract_s: round(probe?.solve_method_s !== undefined ? probe.solve_method_s - probe.search_s : undefined),
    py_json_dump_s: round(probe?.json_dump_s),
    py_exit_to_close_s: round(epochGap(pyExitEpoch, marks.close)),
    node_post_s: round(epochGap(marks.close, runEndEpoch)),
    total_wall_s: round(totalS),
    status,
    reason: reason.slice(0, 300),
    assigned: assignments.length,
    filled,
    coverage_pct: round((100 * filled) / seats, 2),
    objective: objective ?? '',
    best_bound: bestBound ?? '',
    rel_gap: round(gap, 6),
    first_solution_s: round(solutions[0]?.t),
    first_objective: solutions[0]?.objective ?? '',
    num_solutions: probe ? solutions.length : '',
    decision_variables: probe?.decision_variables ?? '',
    model_variables: probe?.model_variables ?? '',
    model_constraints: probe?.model_constraints ?? '',
    num_conflicts: probe?.num_conflicts ?? '',
    num_branches: probe?.num_branches ?? '',
    node_rss_before_mb: round(nodeRssBefore / 2 ** 20, 1),
    node_peak_rss_mb: round(process.resourceUsage().maxRSS / MB, 1),
    py_build_peak_rss_mb: round(probe?.build_peak_rss_kb / MB, 1),
    py_peak_rss_mb: round(probe?.peak_rss_kb / MB, 1),
    validate_s: round(validateS),
    violations: violations.length,
    violation_rules: [...new Set(violations.map((v) => v.rule))].join(' '),
    cpu_model: os.cpus()[0]?.model ?? '',
    cpus_online: os.cpus().length,
    cpus_allowed: os.availableParallelism(),
    mem_total_gb: (os.totalmem() / 2 ** 30).toFixed(1),
    mem_limit_gb: memoryLimitGb(),
    kernel: `${os.type()} ${os.release()}`,
    node_version: process.version,
    ortools_version: probe?.ortools_version ?? '',
    started_at: startedAt,
  };

  const header = Object.keys(row).join(',');
  if (!existsSync(args.csv)) appendFileSync(args.csv, `${header}\n`);
  appendFileSync(args.csv, `${Object.values(row).map(csvCell).join(',')}\n`);
  console.log(`${label} ${status} total=${round(totalS, 2)}s filled=${filled}/${seats} violations=${violations.length}`);
};

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
