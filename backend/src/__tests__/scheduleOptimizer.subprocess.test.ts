/**
 * The OR-Tools wrapper and the solver script as REAL child processes (#836,
 * #837).
 *
 * Kept apart from scheduleOptimizer.test.ts because that suite mocks
 * `child_process` whole, and the defect here only exists between two real
 * ends of a pipe: a python3 that exits before reading its input (as it does
 * when ortools is missing) closes the pipe while a problem larger than the
 * pipe buffer is still being written, and the write fails with EPIPE. With no
 * listener on stdin that error was thrown as an uncaught exception, which
 * took the backend down. A mocked stdin can emit the error, but cannot show
 * that a real pipe produces it on the path the code actually takes.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ScheduleOptimizer } from '../optimization/ScheduleOptimizerORTools';
import type { OptimizationProblem } from '../optimization/types';
import { describeOrtools, solveCpSat } from './helpers/cpSat';
import { runWithCancellation } from '../optimization/cancellation';
import { OptimizationCancelledError } from '../errors';

describe('ScheduleOptimizer with a solver that exits without reading its input', () => {
  let dir: string;
  let stub: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'optimizer-stub-'));
    stub = join(dir, 'exits_immediately.py');
    // What python3 without ortools does: report the import error and exit 1
    // before reading anything from stdin.
    writeFileSync(
      stub,
      "import sys\nsys.stderr.write(\"ModuleNotFoundError: No module named 'ortools'\\n\")\nsys.exit(1)\n"
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('degrades to greedy, and the process survives, when the payload exceeds the pipe buffer', async () => {
    const optimizer = new ScheduleOptimizer();
    (optimizer as unknown as { pythonScriptPath: string }).pythonScriptPath = stub;

    // Far beyond any pipe buffer (64 KiB on Linux), so the write cannot
    // complete before the stub has exited.
    const problem: OptimizationProblem = {
      shifts: [{ id: 's1', date: '2026-03-02', start_time: '09:00', end_time: '17:00', min_staff: 1 }],
      employees: [{ id: 'e1', max_hours_per_week: 40, skills: [], unavailable_dates: [] }],
      constraints: { padding: 'x'.repeat(8 * 1024 * 1024) },
    };

    const result = await optimizer.optimize(problem);

    // Reaching this line at all is the regression: before the fix the EPIPE
    // was an uncaught exception and the test process died.
    expect(result.status).toBe('GREEDY_FALLBACK');
    expect(result.assignments).toEqual([expect.objectContaining({ employeeId: 'e1', shiftId: 's1' })]);
    // And the planner is told why: the child's own error, not the EPIPE that
    // usually reaches Node first.
    expect(result.error).toContain("ModuleNotFoundError: No module named 'ortools'");
  });
});

/**
 * `--time-limit` is the script's whole budget, model build included (#837):
 * a build that leaves less than a second must be reported as no schedule,
 * with the reason, rather than searched past the caller's deadline.
 */
describeOrtools('schedule_optimizer.py time budget', () => {
  it('reports UNKNOWN, naming the build, when the build leaves no time to search', () => {
    const problem: OptimizationProblem = {
      shifts: [{ id: 's1', date: '2026-03-02', start_time: '09:00', end_time: '17:00', min_staff: 1 }],
      employees: [{ id: 'e1', max_hours_per_week: 40, skills: [], unavailable_dates: [] }],
    };

    const result = solveCpSat(problem, process.env, 0.5);

    expect(result.status).toBe('UNKNOWN');
    expect(result.error).toMatch(/building the model took .* time limit/);
  });

  it('stops a build that would outlast the budget (#928)', () => {
    // Everyone can take every shift: 1.8 million pairings, many times what
    // fits in two seconds.
    const problem: OptimizationProblem = {
      shifts: Array.from({ length: 600 }, (_, i) => ({
        id: `s${i}`,
        date: `2026-03-${String((i % 28) + 1).padStart(2, '0')}`,
        start_time: '09:00',
        end_time: '17:00',
        min_staff: 1,
      })),
      employees: Array.from({ length: 3000 }, (_, i) => ({
        id: `e${i}`,
        max_hours_per_week: 40,
        skills: [],
        unavailable_dates: [],
      })),
    };

    const result = solveCpSat(problem, process.env, 2);

    expect(result.status).toBe('UNKNOWN');
    expect(Number(/building the model took ([\d.]+)s/.exec(result.error ?? '')?.[1])).toBeLessThan(3);
  });

  it('counts the ortools import against the budget, measuring from process start', () => {
    // The import alone takes a few hundred milliseconds; a clock started
    // after it (as it once was) reported a few milliseconds for a tiny model.
    const problem: OptimizationProblem = {
      shifts: [{ id: 's1', date: '2026-03-02', start_time: '09:00', end_time: '17:00', min_staff: 1 }],
      employees: [{ id: 'e1', max_hours_per_week: 40, skills: [], unavailable_dates: [] }],
    };

    const result = solveCpSat(problem, process.env, 0.5);

    const elapsed = Number(/took ([\d.]+)s/.exec(result.error ?? '')?.[1]);
    expect(elapsed).toBeGreaterThanOrEqual(0.1);
  });
});

/**
 * Cooperative cancellation reaches the solver child (#966). A cancelled run
 * must stop the CP-SAT process — not leave it computing a schedule nobody
 * will read — and must not fall back to greedy, which would produce, and let
 * the caller persist, the very schedule the planner just cancelled.
 */
describe('ScheduleOptimizer under a cancellation signal', () => {
  let dir: string;
  let stub: string;
  const problem: OptimizationProblem = {
    shifts: [{ id: 's1', date: '2026-03-02', start_time: '09:00', end_time: '17:00', min_staff: 1 }],
    employees: [{ id: 'e1', max_hours_per_week: 40, skills: [], unavailable_dates: [] }],
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'optimizer-stub-'));
    stub = join(dir, 'solves_forever.py');
    // A solve that takes far longer than the test: reads its input, then waits.
    writeFileSync(stub, 'import sys, time\nsys.stdin.read()\ntime.sleep(60)\n');
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const optimizerOnStub = () => {
    const optimizer = new ScheduleOptimizer();
    (optimizer as unknown as { pythonScriptPath: string }).pythonScriptPath = stub;
    return optimizer;
  };

  it('stops the running solver and rejects as cancelled, without a greedy fallback', async () => {
    const controller = new AbortController();
    const greedy = jest.spyOn(ScheduleOptimizer.prototype, 'generateGreedySchedule');
    const started = Date.now();
    setTimeout(() => controller.abort(), 300);

    await expect(
      runWithCancellation(controller.signal, () => optimizerOnStub().optimize(problem))
    ).rejects.toBeInstanceOf(OptimizationCancelledError);

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(greedy).not.toHaveBeenCalled();
    greedy.mockRestore();
  });

  it('does not start a solve at all for a run already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runWithCancellation(controller.signal, () => optimizerOnStub().optimize(problem))
    ).rejects.toBeInstanceOf(OptimizationCancelledError);
  });

  it('refuses a greedy run that was cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runWithCancellation(controller.signal, () => optimizerOnStub().generateGreedySchedule(problem))
    ).rejects.toBeInstanceOf(OptimizationCancelledError);
  });
});
