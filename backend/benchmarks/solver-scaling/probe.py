"""
Timing probe for schedule_optimizer.py, used by the solver-scaling benchmark.

The benchmark measures the production path end to end — Node's
ScheduleOptimizer.optimize() spawning `python3 schedule_optimizer.py` — so the
script cannot be called differently from how production calls it. Instead,
run.ts puts a `python3` shim first on PATH that execs this file with the
script path as its first argument. The probe then runs the UNMODIFIED
script's own main() in-process and only observes it:

- it wraps a few existing methods (build_model, solve, CpSolver.Solve,
  json.load/json.dump) with timers, and attaches a solution callback to the
  CP-SAT search to record every improving solution;
- it changes no parameter, no argument and nothing on stdout, so the Node
  side receives byte-for-byte what it would receive without the probe.

Measurements go to the JSON file named by BENCH_PROBE_OUT, written when the
script exits (sys.exit is how main() returns, so the probe catches
SystemExit, records, and re-raises it with the same code).

Clocks: phase durations use time.perf_counter() (monotonic, high resolution);
time.time() epoch stamps are recorded alongside so run.ts can line phases up
with its own Date-based stamps for the Node <-> Python hand-offs.
"""

import importlib.util
import json
import os
import resource
import sys
import time

PROBE_START_PERF = time.perf_counter()
PROBE_START_EPOCH = time.time()

script_path = sys.argv[1]
sys.argv = [script_path] + sys.argv[2:]
spec = importlib.util.spec_from_file_location('schedule_optimizer', script_path)
optimizer_module = importlib.util.module_from_spec(spec)
# Executing the module imports ortools; that cost is "import" below.
spec.loader.exec_module(optimizer_module)
cp_model = optimizer_module.cp_model
import ortools  # noqa: E402 - already loaded by the script; only read for its version

record = {
    'probe_start_epoch': PROBE_START_EPOCH,
    'import_s': time.perf_counter() - PROBE_START_PERF,
    'ortools_version': ortools.__version__,
    'solutions': [],
}


def peak_rss_kb() -> int:
    # Linux reports ru_maxrss in KiB: the high-water mark of this process so far.
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss


def timed(name, fn):
    def wrapper(*args, **kwargs):
        start = time.perf_counter()
        record[f'{name}_start_epoch'] = time.time()
        try:
            return fn(*args, **kwargs)
        finally:
            record[f'{name}_s'] = time.perf_counter() - start
            record[f'{name}_peak_rss_kb'] = peak_rss_kb()
    return wrapper


class _Json:
    """Stands in for the module's `json` name; times load/dump, delegates the rest."""

    def __getattr__(self, name):
        return getattr(json, name)

    load = staticmethod(timed('json_load', json.load))

    @staticmethod
    def dump(obj, fp, **kwargs):
        # Serialised once to measure size, then written exactly as json.dump
        # would have written it (same kwargs, so the same bytes).
        def write():
            text = json.dumps(obj, **kwargs)
            record['output_bytes'] = len(text.encode())
            fp.write(text)
        timed('json_dump', write)()


optimizer_module.json = _Json()

cls = optimizer_module.ScheduleOptimizerORTools
original_build = cls.build_model


def build_model(self):
    record['_optimizer'] = self
    return timed('build', original_build)(self)


cls.build_model = build_model
cls.solve = timed('solve_method', cls.solve)


class _Trace(cp_model.CpSolverSolutionCallback):
    """Records (wall time, objective, best bound) for every improving solution."""

    def on_solution_callback(self):
        record['solutions'].append({
            't': self.WallTime(),
            'objective': self.ObjectiveValue(),
            'bound': self.BestObjectiveBound(),
        })


original_solve = cp_model.CpSolver.Solve


def solve(self, model, solution_callback=None):
    callback = solution_callback or _Trace()
    params = self.parameters
    record['workers'] = params.num_search_workers or params.num_workers
    record['time_limit_s'] = params.max_time_in_seconds
    start = time.perf_counter()
    record['search_start_epoch'] = time.time()
    status = original_solve(self, model, callback)
    record['search_s'] = time.perf_counter() - start
    record['search_peak_rss_kb'] = peak_rss_kb()
    record['solver_wall_s'] = self.WallTime()
    record['num_conflicts'] = self.NumConflicts()
    record['num_branches'] = self.NumBranches()
    record['best_bound'] = self.BestObjectiveBound()
    record['status'] = self.StatusName(status)
    return status


cp_model.CpSolver.Solve = solve


def write_record(exit_code):
    record['exit_code'] = exit_code
    record['exit_epoch'] = time.time()
    # Peak RSS is taken BEFORE the model statistics below, which read the
    # model proto and must not inflate the figure being reported.
    record['peak_rss_kb'] = peak_rss_kb()
    optimizer = record.pop('_optimizer', None)
    if optimizer is not None:
        proto = optimizer.model.Proto()
        record['model_variables'] = len(proto.variables)
        record['model_constraints'] = len(proto.constraints)
        record['decision_variables'] = len(getattr(optimizer, 'assignments', {}))
    out = os.environ.get('BENCH_PROBE_OUT')
    if out:
        with open(out, 'w') as fh:
            json.dump(record, fh)


try:
    optimizer_module.main()
    code = 0
except SystemExit as exc:
    code = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
sys.stdout.flush()
write_record(code)
sys.exit(code)
