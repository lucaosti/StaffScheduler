#!/usr/bin/env python3
"""
Staff Schedule Optimizer using Google OR-Tools CP-SAT Solver

Constraint Programming approach inspired by PoliTO_Timetable_Allocator.
Uses Google OR-Tools CP-SAT solver for optimal staff scheduling.

Key Features:
- Hard constraints: coverage, availability, max hours, no double-booking
- Soft constraints: preferences (correlations), fairness, rest periods
- Weighted objective function with customizable priorities
- Efficient CP-SAT solver with optimal/near-optimal solutions

Input: JSON with shifts, employees, skills, preferences, constraints
Output: JSON with optimal assignments and statistics

Usage:
    python schedule_optimizer.py input.json output.json
    python schedule_optimizer.py --stdin --stdout < input.json > output.json
"""

import os
import sys
import json
import math
import time
import argparse
from datetime import datetime
from typing import Dict, Iterator, List, Optional, Tuple

# The caller's budget runs from process start, so the clock starts BEFORE the
# ortools import, which alone takes a large fraction of a second (see
# solve_time_budget). The standard-library imports above cost nothing by
# comparison.
PROCESS_START = time.monotonic()

from ortools.sat.python import cp_model  # noqa: E402 - imported after the clock on purpose


class BuildTimeout(Exception):
    """The model build used up the time it had."""


class ScheduleOptimizerORTools:
    """
    Schedule optimizer using Google OR-Tools CP-SAT solver.
    Inspired by PoliTO's constraint programming approach.
    """
    
    def __init__(self, problem_data: Dict, build_deadline: float = math.inf):
        """`build_deadline`: the time.monotonic() at which build_model gives up."""
        self.build_deadline = build_deadline
        self.data = problem_data
        self.model = cp_model.CpModel()
        self.assignments = {}  # (employee_id, shift_id) -> BoolVar
        # The same variables by where they are read: scanning every shift for
        # every employee made the build quadratic in the headcount (#928).
        self._own_by_ord = {}  # employee_id -> day ordinal -> [(shift_id, BoolVar)]
        self._on_shift = {}  # shift_id -> [(employee_id, BoolVar)]
        self.hours_worked = {}  # employee_id -> IntVar (weekly hours)
        self.coverage_shortfall = {}  # shift_id -> IntVar (staff missing below min_staff)
        self.coverage_surplus = {}  # shift_id -> IntVar (staff scheduled beyond min_staff)
        self.qualified_shortfall = {}  # (shift_id, skill) -> IntVar (qualified people missing)
        self.over_committed = []  # employees whose fixed external work already breaches a cap
        self._day_worked_cache: Dict[str, Dict[int, object]] = {}
        
        # Extract data
        self.shifts = {s['id']: s for s in problem_data['shifts']}
        self.employees = {e['id']: e for e in problem_data['employees']}
        self.skills = problem_data.get('skills', {})
        self.preferences = problem_data.get('preferences', {})
        self.constraints_config = problem_data.get('constraints', {})
        # Commitments on THIS schedule: pairings a previous run published and
        # people have been told about. Distinct from existing_assignments,
        # which are other schedules' shifts and merely consume capacity.
        self.pairings = problem_data.get('pairings', []) or []
        self.pinned = {
            (str(p['employee_id']), str(p['shift_id']))
            for p in problem_data.get('pinned_assignments', []) or []
        }
        self.weights = problem_data.get('weights', self._default_weights())

        # Per-shift facts every builder needs, computed ONCE. They used to be
        # recomputed inside the builders' loops — bounds with strptime on every
        # pairwise comparison, for every employee — which made the model build
        # O(E * S^2) date parses and took two minutes on a 100 x 336 month on
        # its own, while the watchdog allowed none of it (#837).
        self._ords = {
            sid: datetime.strptime(s['date'], '%Y-%m-%d').toordinal()
            for sid, s in self.shifts.items()
        }
        # First and last day the rest goal measures over; without a period, from
        # the first shift to the last. Mirrors spanOf in restAndTimeOff.ts.
        period = problem_data.get('period')
        days = [
            datetime.strptime(period[key], '%Y-%m-%d').toordinal() for key in ('start', 'end')
        ] if period else list(self._ords.values())
        self._span = (min(days), max(days)) if days else ()
        self._bounds = {sid: self._abs_bounds(s) for sid, s in self.shifts.items()}
        self._minutes = {sid: self._shift_minutes(s) for sid, s in self.shifts.items()}
        self._shifts_by_ord: Dict[int, List[str]] = {}
        for sid, o in self._ords.items():
            self._shifts_by_ord.setdefault(o, []).append(sid)
        # Conflict cliques per rest value, in minutes; see _conflict_cliques.
        self._clique_cache: Dict[int, Dict[str, List[int]]] = {}

    def _default_weights(self) -> Dict[str, float]:
        """Default constraint weights (similar to PoliTO Parameters.py)."""
        return {
            # Hard constraints (high penalties)
            'shift_coverage': 100.0,
            'no_double_booking': 90.0,
            'skill_requirements': 85.0,
            'availability': 80.0,
            'max_hours_per_week': 75.0,
            
            # Soft constraints (optimization)
            'employee_preferences': 55.0,  # Similar to teaching_overlaps in PoliTO
            'workload_fairness': 40.0,
            'consecutive_days': 30.0,
            'rest_periods': 25.0,
            'shift_continuity': 20.0
        }
    
    def build_model(self):
        """Build the CP-SAT model with all constraints.

        The hard-constraint set below is kept in lock-step with the canonical
        definition in backend/src/optimization/constraintValidator.ts and with
        the TypeScript greedy engine (ScheduleOptimizer.evaluateCandidate). The
        optimizer.parity.test.ts suite runs both engines against that one
        validator, so any rule added here without a matching rule there (or
        vice-versa) turns the parity suite red. Rest, daily-cap,
        consecutive-days and cross-schedule ("external") load used to be missing
        from this model — they are now enforced as hard constraints so a CP-SAT
        solution can never be one the greedy path would have rejected.
        """
        print("Building CP-SAT model...", file=sys.stderr)

        # External assignments = shifts the employee already holds on *other*
        # schedules. They are fixed facts (never decision variables) but must
        # count toward this employee's rest, daily, weekly and consecutive-day
        # limits, otherwise back-to-back schedule periods are optimized in
        # isolation and can jointly bust a limit each satisfies alone.
        self.external_by_employee = {
            emp_id: emp.get('existing_assignments', []) or []
            for emp_id, emp in self.employees.items()
        }

        # An employee whose fixed external work ALREADY breaches a cap makes the
        # model infeasible on its own — no decision here can repair a fact from
        # another schedule. They are diagnosed and excluded rather than allowed
        # to fail the whole run: they cannot legally take more work in any case,
        # so removing them changes no legal outcome, and the engine keeps
        # answering for everyone else. Same principle that made coverage a
        # target rather than a hard constraint.
        self.over_committed = self._diagnose_over_commitment()
        excluded = {f['employee_id'] for f in self.over_committed}
        if excluded:
            for emp_id in excluded:
                self.employees.pop(emp_id, None)
            print(
                f'Excluded {len(excluded)} over-committed employee(s) from assignment',
                file=sys.stderr,
            )

        # 1. Create assignment variables
        self._create_assignment_variables()

        # 2. Add hard constraints (order mirrors evaluateCandidate)
        self._add_shift_coverage_constraints()
        self._add_qualified_staff_constraints()
        self._add_pairing_constraints()
        self._add_shift_conflict_constraints()
        self._add_daily_hours_constraints()
        self._add_max_hours_constraints()
        self._add_average_hours_constraints()
        self._add_max_consecutive_days_constraints()

        # 3. Build objective function
        self._build_objective_function()

        # 4. Refuse an objective CP-SAT cannot represent exactly, before solving.
        self._check_objective_magnitude()

        print(f"Model built: {len(self.assignments)} assignment variables", file=sys.stderr)

    def _abs_bounds(self, shift: Dict) -> Tuple[int, int]:
        """Absolute [start, end] minutes for a shift on the global calendar,
        rolling an overnight shift's end into the next day. Mirrors
        ScheduleOptimizer._shiftBoundsMs so cross-day overlap and rest match."""
        day = datetime.strptime(shift['date'], '%Y-%m-%d').toordinal() * 1440
        start = day + self._parse_time(shift['start_time'])
        end = day + self._parse_time(shift['end_time'])
        if end <= start:
            end += 1440
        return start, end
    
    def _is_eligible(self, employee: Dict, shift: Dict) -> bool:
        """
        Whether this pairing is possible at all, from facts known before search.

        Skills, policies and declared unavailability are STATIC: nothing the
        solver decides can change whether someone holds a qualification or
        booked that day off. So a pairing failing one can be excluded from the model
        rather than represented and then forbidden. Holding the required skills
        at all is checked by _create_assignment_variables, for many shifts at once.
        """
        # Proficiency. An absent requirement means any level will do, and an
        # absent level on the employee means "unknown" rather than "novice", so
        # a problem carrying no levels behaves exactly as before. Kept in
        # lock-step with constraintValidator, which is the authority.
        required_levels = shift.get('required_skill_levels') or {}
        emp_levels = employee.get('skill_levels') or {}
        for skill, needed in required_levels.items():
            level = emp_levels.get(skill)
            if level is not None and level < needed:
                return False
        if shift['date'] in employee.get('unavailable_dates', []):
            return False
        shift_id = shift['id']
        if shift_id in employee.get('unavailable_shift_ids', []):
            return False
        return shift_id not in (employee.get('barred_shift_ids') or [])

    def _each_employee(self) -> Iterator[Tuple[str, Dict]]:
        """
        The employees, for the loops that build the model. They are where a
        large build spends its time, so the deadline is checked here (#928):
        without it the caller killed the process in the middle of the build and
        the reason was lost.
        """
        for employee_id, employee in self.employees.items():
            if time.monotonic() > self.build_deadline:
                raise BuildTimeout()
            yield employee_id, employee

    def _own(self, employee_id: str) -> List[Tuple[str, object]]:
        """The (shift_id, variable) pairs of the shifts this employee can take."""
        return [pair for pairs in self._own_by_ord[employee_id].values() for pair in pairs]

    def _var(self, employee_id: str, shift_id: str):
        """The decision variable for a pairing, or None when it was excluded."""
        return self.assignments.get((employee_id, shift_id))

    def _diagnose_over_commitment(self) -> List[Dict]:
        """
        Employees whose FIXED external work already breaches a cap.

        WHY THIS IS THE ONLY DIAGNOSIS THE MODEL STILL NEEDS. Before coverage
        became a minimised shortfall (rather than a hard constraint), INFEASIBLE
        could mean almost anything, and the issue asking for explainability
        assumed a general unsat-core mechanism was required. Measuring after the
        change showed otherwise: assigning NOTHING now satisfies every remaining
        hard constraint — max_staff, double-booking, minimum rest, the hours
        caps and consecutive days are all upper bounds that an empty schedule
        meets — and skills and availability no longer produce constraints at
        all, since ineligible pairings simply get no variable.

        So exactly one thing can still make the model infeasible: an employee's
        `existing_assignments` — shifts they already hold on OTHER schedules,
        which are fixed facts here — already exceeding a daily, weekly or
        consecutive-day limit on their own. No decision this solver makes can
        repair that.

        That makes an unsat core the wrong tool. The condition is checkable
        deterministically before solving, in one pass over data we already
        have, and yields the employee, the rule and the numbers rather than a
        set of opaque literals. It is also cheaper: assumption literals disable
        parts of CP-SAT's presolve for every run, to explain a case that should
        be rare.

        The over-committed employee is then EXCLUDED from assignment rather
        than making the whole run fail. They cannot legally take more work in
        any case, so removing them changes no legal outcome — and it keeps the
        engine answering for everyone else, which is the same principle that
        made coverage a target instead of a constraint.
        """
        findings: List[Dict] = []
        for employee_id, employee in self.employees.items():
            external = self.external_by_employee.get(employee_id, [])
            if not external:
                continue

            # Daily. In minutes, like the constraints this diagnosis must agree
            # with: were it in whole hours while _add_daily_hours_constraints
            # is in minutes, an 8.5h external under an 8h cap would pass here
            # as 8h and then make the model INFEASIBLE there (#834).
            minutes_by_date: Dict[str, int] = {}
            for ext in external:
                minutes_by_date[ext['date']] = (
                    minutes_by_date.get(ext['date'], 0) + self._shift_minutes(ext)
                )
            for date, minutes in sorted(minutes_by_date.items()):
                daily_budget = self._daily_budget_hours(employee, date)
                if minutes > self._cap_minutes(daily_budget):
                    findings.append({
                        'employee_id': employee_id,
                        'rule': 'daily-hours',
                        'detail': (
                            f'already holds {minutes / 60:g}h on {date} from other schedules, '
                            f'exceeding the {daily_budget:g}h daily limit'
                        ),
                    })

            # Rolling weekly.
            weekly_cap = employee.get('max_hours_per_week')
            if weekly_cap:
                ords = [
                    (datetime.strptime(ext['date'], '%Y-%m-%d').toordinal(),
                     self._shift_minutes(ext))
                    for ext in external
                ]
                for anchor, _ in ords:
                    window = sum(m for o, m in ords if anchor <= o < anchor + 7)
                    if window > self._cap_minutes(weekly_cap):
                        findings.append({
                            'employee_id': employee_id,
                            'rule': 'weekly-hours',
                            'detail': (
                                f'already holds {window / 60:g}h in the 7 days from '
                                f'{datetime.fromordinal(anchor).date()} on other schedules, '
                                f'exceeding the {weekly_cap}h weekly limit'
                            ),
                        })
                        break

            # Consecutive days.
            max_consec = employee.get('max_consecutive_days')
            if max_consec:
                days = sorted({
                    datetime.strptime(ext['date'], '%Y-%m-%d').toordinal() for ext in external
                })
                run = 1
                # Indexed rather than `zip(days, days[1:])`: ruff requires an
                # explicit `strict=` on zip (B905), and that keyword is Python
                # 3.10+ while requirements.txt supports 3.8+. Indexing sidesteps
                # both without a version guard.
                for i in range(1, len(days)):
                    run = run + 1 if days[i] == days[i - 1] + 1 else 1
                    if run > max_consec:
                        findings.append({
                            'employee_id': employee_id,
                            'rule': 'consecutive-days',
                            'detail': (
                                f'already works {run} consecutive days on other schedules, '
                                f'exceeding the limit of {max_consec}'
                            ),
                        })
                        break

        return findings

    def _create_assignment_variables(self):
        """
        One boolean per FEASIBLE (employee, shift) pairing.

        WHY NOT EVERY PAIR. It used to be every pair unconditionally, and the
        skill and availability builders then pinned the impossible ones to 0 —
        so the model carried a variable, a constraint and the propagation cost
        for pairings that could never be anything but zero. With 2,000 shifts
        and 100 employees that is 200,000 variables before any structural
        filtering, and the excluded fraction is large in exactly the cases that
        matter: specialised skills and heavy leave periods.

        The model is not made smaller in meaning, only in size: the solution
        space is identical, because the omitted variables were fixed at 0.

        Everything downstream reads pairings through `_var`, which returns None
        for an excluded pairing. Sums simply skip it — omitting a term that was
        pinned to 0 changes nothing — and pairwise constraints skip when either
        side is absent, since a constraint on an impossible assignment is
        vacuous.
        """
        # Shifts asking for the same skills pass or fail together, and skills
        # rule out most pairings.
        by_skills: Dict[frozenset, List[Dict]] = {}
        for shift in self.shifts.values():
            by_skills.setdefault(frozenset(shift.get('required_skills', [])), []).append(shift)

        self._on_shift = {shift_id: [] for shift_id in self.shifts}
        for employee_id, employee in self._each_employee():
            held = set(employee.get('skills', []))
            own = self._own_by_ord[employee_id] = {}
            for required, shifts in by_skills.items():
                if not required <= held:
                    continue
                for shift in shifts:
                    if not self._is_eligible(employee, shift):
                        continue
                    shift_id = shift['id']
                    var = self.model.NewBoolVar(f'assign_e{employee_id}_s{shift_id}')
                    self.assignments[(employee_id, shift_id)] = var
                    self._on_shift[shift_id].append((employee_id, var))
                    own.setdefault(self._ords[shift_id], []).append((shift_id, var))

        print(
            f'Eligible pairings: {len(self.assignments)} of '
            f'{len(self.shifts) * len(self.employees)}',
            file=sys.stderr,
        )
    
    def _add_shift_coverage_constraints(self):
        """
        max_staff is HARD; min_staff is a TARGET whose shortfall is minimised.

        WHY min_staff IS NOT HARD. It used to be, and the consequence was
        backwards: when the available staff could not cover even one shift,
        CP-SAT proved the whole model INFEASIBLE and returned nothing, so the
        run degraded to the greedy engine. The harder the problem, the worse
        the engine you got — and understaffing is the normal condition in
        workforce management, not an exceptional one. A single uncoverable
        shift discarded the optimum for all the others.

        It also made the degradation signal misleading. `degraded: true` is
        meant to say "the optimal engine was unavailable"; there the engine ran
        fine and correctly proved the model as stated had no solution. The
        model was wrong, not the run.

        Shortfall is therefore a variable per shift, minimised at the MEDIUM
        objective level (see _build_objective_function), so it outranks every
        soft preference but can never make the problem infeasible. INFEASIBLE
        now means what it should: a genuine conflict among rest, skill,
        availability or hours rules.

        WHY max_staff STAYS HARD. It is a real physical ceiling — only so many
        people fit behind a counter or on a ward round — not a preference.

        WHY NOTHING REWARDS STAFFING BETWEEN min AND max. The objective used to
        add a flat reward for EVERY assignment, which combined with the hard
        bounds meant the solver always filled every shift to max_staff: more
        people was always worth more, and nothing charged for them. So
        min_staff never functioned as a target at all, and the greedy engine
        (which fills only to min_staff) produced systematically different
        staffing from the same input, invisibly — the parity suite asserts
        hard-constraint validity, never staffing level. Coverage is now
        expressed solely as shortfall BELOW min_staff, so the two engines aim
        at the same thing.
        """
        for shift_id, shift in self.shifts.items():
            min_staff = shift.get('min_staff', 1)
            max_staff = shift.get('max_staff', min_staff + 2)

            assignments_for_shift = [var for _, var in self._on_shift[shift_id]]

            # Hard ceiling.
            self.model.Add(sum(assignments_for_shift) <= max_staff)

            # shortfall = max(0, min_staff - assigned), expressed with the
            # standard CP-SAT idiom: bound it below by both 0 and the deficit,
            # and let the objective (which minimises it) push it down to the
            # true maximum. An equality would need an auxiliary boolean per
            # shift for no benefit, since nothing rewards a LARGER shortfall.
            shortfall = self.model.NewIntVar(0, min_staff, f'shortfall_s{shift_id}')
            self.model.Add(shortfall >= min_staff - sum(assignments_for_shift))
            self.coverage_shortfall[shift_id] = shortfall

            # surplus = max(0, assigned - min_staff): people scheduled beyond
            # what the shift requires. Tracked so the objective can charge for
            # them; see _build_objective_function for why that is necessary
            # once workload fairness enters the model.
            surplus_cap = max(0, max_staff - min_staff)
            surplus = self.model.NewIntVar(0, surplus_cap, f'surplus_s{shift_id}')
            self.model.Add(surplus >= sum(assignments_for_shift) - min_staff)
            # The cap is kept alongside the variable rather than read back from
            # the solver's proto: `var.Proto().domain` is an internal detail
            # whose shape is not part of the OR-Tools public API and differs
            # between versions. Storing what we already know avoids depending
            # on it at all.
            self.coverage_surplus[shift_id] = (surplus, surplus_cap)
    
    def _add_qualified_staff_constraints(self):
        """
        "At least N people on this shift at proficiency L or above."

        WHY THIS IS NOT THE PROFICIENCY FILTER. `required_skill_levels` says
        EVERYONE assigned must be at least this good, and is enforced by
        excluding under-qualified pairings from the model entirely. This is a
        COUNT over the shift: one senior per night shift does not mean everyone
        must be senior, and requiring that would make most rotas unstaffable.
        The two are independent requirements over the same shift.

        WHY A MINIMISED SHORTFALL RATHER THAN A HARD CONSTRAINT. Exactly the
        reasoning that made coverage a target: made hard, a period with no
        available senior yields no schedule at all, and the harder the problem
        the worse the answer. The deficit joins the coverage shortfall at
        MEDIUM, so it outranks every preference but can never make the model
        infeasible.

        An unknown proficiency does NOT count toward the requirement — the
        reverse of the eligibility filter, where unknown means "no reason to
        exclude". Here it would mean asserting a competence nobody recorded, on
        the one rule that exists to guarantee it.
        """
        for shift_id, shift in self.shifts.items():
            requirements = shift.get('qualified_staff') or {}
            for skill, spec in requirements.items():
                level = spec.get('level')
                needed = spec.get('count')
                if not level or not needed:
                    continue

                qualifying = [
                    var for emp_id, var in self._on_shift[shift_id]
                    if skill in self.employees[emp_id].get('skills', [])
                    and (self.employees[emp_id].get('skill_levels') or {}).get(skill, 0) >= level
                ]

                shortfall = self.model.NewIntVar(
                    0, needed, f'qual_short_s{shift_id}_{skill}'
                )
                # max(0, needed - qualified), the same idiom as coverage: bound
                # below by the deficit and let the objective push it down.
                self.model.Add(shortfall >= needed - sum(qualifying))
                self.qualified_shortfall[(shift_id, skill)] = shortfall

    def _add_pairing_constraints(self):
        """
        Who may share a shift.

        `apart`: the two must not both be on a shift — `a + b <= 1`.
        `requires`: the dependent may only work a shift the other also works —
        `a <= b`. DIRECTIONAL on purpose: a trainee must not work
        unsupervised, but the supervisor works fine alone, and a symmetric rule
        would forbid the supervisor from taking any shift the trainee is not
        on.

        WHY THESE CAN BE HARD, WHICH THEY COULD NOT HAVE BEEN BEFORE. While
        coverage was a hard constraint, "the trainee may only work with their
        supervisor" could make a period INFEASIBLE — no supervisor available,
        no schedule at all. Now that coverage is a minimised shortfall an
        unsatisfiable pairing simply leaves that person unassigned and the
        shift short, which is reported. So the rule is enforced exactly rather
        than approximated, and its cost surfaces in a number the planner
        already reads.

        Unlike skills and availability these cannot be folded into variable
        existence: whether a pairing is legal depends on who ELSE is assigned,
        so they are genuine constraints rather than an eligibility filter.

        People already holding the shift (`held_employee_ids`) are present
        without being assignable, so a rule about them binds the other person.
        """
        for rule in self.pairings:
            emp = str(rule.get('employee_id'))
            other = str(rule.get('other_id'))
            kind = rule.get('kind')
            for shift_id, shift in self.shifts.items():
                held = shift.get('held_employee_ids') or []
                a = self._var(emp, shift_id)
                b = self._var(other, shift_id)
                if kind == 'apart':
                    if a is not None and other in held:
                        self.model.Add(a == 0)
                    if b is not None and emp in held:
                        self.model.Add(b == 0)
                    if a is not None and b is not None:
                        self.model.Add(a + b <= 1)
                elif kind == 'requires' and a is not None and other not in held:
                    # With no variable the other person cannot work this shift
                    # at all, so the dependent must not either.
                    self.model.Add(a == 0 if b is None else a <= b)

    def _add_shift_conflict_constraints(self):
        """
        HARD: no double-booking and minimum rest, as ONE relation.

        Two shifts conflict for an employee when they overlap OR leave less
        than `min_hours_between_shifts` of rest between them — absolute
        (date + time) bounds, overnight-aware, so a night shift is compared
        with the next day's shifts too. Same rules as the validator's
        double-booking and min-rest checks, ComplianceEngine.checkMinRest and
        the greedy's evaluateCandidate steps 2 and 2b.

        WHY ONE RELATION. Both rules reduce to the same test once each shift's
        interval is extended by the required rest: a and b conflict exactly
        when [start, end + rest) of one meets that of the other (an overlap
        meets for any rest >= 0; a gap g meets precisely when g < rest). So
        the conflict graph is an INTERVAL graph, whose maximal cliques a
        single sweep finds — and one AddAtMostOne per maximal clique says
        everything the pairwise `v1 + v2 <= 1` constraints said, because every
        conflicting pair lies inside some maximal clique.

        WHY IT CHANGED (#837). The two builders this replaces compared every
        pair of shifts for every employee and recomputed both shifts' bounds,
        with strptime, on every comparison: O(E * S^2), about 33 million
        date parses on a 100 x 336 month, and a build of two minutes on its
        own. The cliques depend only on the shifts and the rest value, so they
        are computed once per distinct rest value and reused for every
        employee; an at-most-one over a clique is also a tighter relaxation
        for the solver than the pairwise constraints it implies.

        The requirement is converted to minutes rounding UP, never through
        `int(hours)`: that truncated 10.5h of required rest to 10h, so a 10h
        gap passed here and failed the validator (#834). Up is the safe
        direction for a minimum, as down is for a cap.

        External assignments are fixed neighbours: a decision shift meeting
        one is forced off.
        """
        for employee_id, employee in self._each_employee():
            # The employee's own requirement (#838): a contract can ask for
            # more rest than the organization's default. Cliques are cached
            # per rest value, so a workforce on two or three distinct values
            # costs two or three sweeps, not one per person.
            rest_minutes = self._rest_minutes(employee)
            cliques_of = self._conflict_cliques(rest_minutes)
            external = [self._abs_bounds(ext) for ext in self.external_by_employee[employee_id]]
            present: Dict[int, List] = {}
            for sid, var in self._own(employee_id):
                for clique in cliques_of.get(sid, []):
                    present.setdefault(clique, []).append(var)
                start, end = self._bounds[sid]
                if any(
                    start < ext_end + rest_minutes and ext_start < end + rest_minutes
                    for ext_start, ext_end in external
                ):
                    self.model.Add(var == 0)
            for clique_vars in present.values():
                if len(clique_vars) > 1:
                    self.model.AddAtMostOne(clique_vars)

    def _rest_minutes(self, employee: Dict) -> int:
        """
        Rest this employee needs between two shifts, in whole minutes rounded
        up: their own `min_hours_between_shifts`, else the problem-wide one,
        else 8 h. The precedence of constraintValidator's minRestHoursFor,
        which is the authority.
        """
        hours = employee.get('min_hours_between_shifts')
        if hours is None:
            hours = self.constraints_config.get('min_hours_between_shifts', 8)
        return math.ceil(float(hours) * 60 - 1e-9)

    def _conflict_cliques(self, rest_minutes: int) -> Dict[str, List[int]]:
        """
        The maximal cliques (of two or more shifts) of the conflict graph each
        shift belongs to, as clique numbers, for one rest value: found by a
        sweep over the rest-extended intervals.

        Ends sort before starts at the same instant: the intervals are
        half-open, so a shift starting exactly when another's rest runs out
        does not conflict with it — the `gap < rest` of the pairwise rule.
        A clique is maximal when the sweep is about to drop an interval after
        having added one since the last clique it reported.
        """
        cached = self._clique_cache.get(rest_minutes)
        if cached is not None:
            return cached

        events = []
        for sid, (start, end) in self._bounds.items():
            events.append((start, 1, sid))
            events.append((end + rest_minutes, 0, sid))
        events.sort(key=lambda e: (e[0], e[1]))

        cliques_of: Dict[str, List[int]] = {}
        found = 0
        active: Dict[str, None] = {}  # insertion-ordered set
        grew = False
        for _, is_start, sid in events:
            if is_start:
                active[sid] = None
                grew = True
            else:
                if grew and len(active) > 1:
                    for member in active:
                        cliques_of.setdefault(member, []).append(found)
                    found += 1
                grew = False
                del active[sid]

        self._clique_cache[rest_minutes] = cliques_of
        return cliques_of

    def _parse_time(self, time_str: str) -> int:
        """Parse time string to minutes since midnight."""
        parts = time_str.split(':')
        return int(parts[0]) * 60 + int(parts[1])
    
    # Skill requirements and declared availability are enforced by
    # _create_assignment_variables: a pairing failing either is never given a
    # variable, so there is nothing left to constrain. The builders that used
    # to pin those variables to 0 are gone rather than kept as no-ops —
    # a constraint that can never bind is a claim the reader has to verify.

    def _add_daily_hours_constraints(self):
        """
        HARD: an employee's assigned hours on any single date must stay within a
        one-day budget (see _daily_budget_hours). Mirrors the validator's
        daily-hours rule and evaluateCandidate step 5. External hours on the
        date are pre-charged against the budget.

        Counted in MINUTES. Whole hours truncated 08:00–16:30 to 8h, so an
        8.5h shift fit an 8h cap here while the validator and the greedy
        rejected it (#834); and a fractional cap such as 8.5h was not even an
        integer the model could hold, so building it raised and the run fell
        back to greedy.
        """
        for employee_id, employee in self._each_employee():
            # Pre-existing external minutes per date.
            external_minutes_by_date: Dict[str, int] = {}
            for ext in self.external_by_employee[employee_id]:
                external_minutes_by_date[ext['date']] = (
                    external_minutes_by_date.get(ext['date'], 0) + self._shift_minutes(ext)
                )

            for pairs in self._own_by_ord[employee_id].values():
                date = self.shifts[pairs[0][0]]['date']
                budget_minutes = self._cap_minutes(self._daily_budget_hours(employee, date))
                self.model.Add(
                    sum(v * self._minutes[sid] for sid, v in pairs)
                    + external_minutes_by_date.get(date, 0) <= budget_minutes
                )

    def _add_max_hours_constraints(self):
        """
        HARD: rolling 7-day hours cap. For every worked date `d` (decision or
        external), the hours assigned in the window [d, d+7) must not exceed
        max_hours_per_week. This replaces the old ISO-calendar-week grouping,
        which let an employee work e.g. Thu–Sun of one week and Mon–Wed of the
        next (11 days) without either "week" tripping. The forward-window form
        matches the validator exactly. External hours in the window count too.

        In minutes, for the reason given in _add_daily_hours_constraints: five
        8.5h shifts are 42.5h, which whole hours read as exactly 40 (#834).
        """
        for employee_id, employee in self._each_employee():
            max_hours = employee.get('max_hours_per_week')
            if not max_hours:
                continue
            cap_minutes = self._cap_minutes(max_hours)

            externals = self.external_by_employee[employee_id]
            external_ord = [
                (datetime.strptime(ext['date'], '%Y-%m-%d').toordinal(),
                 self._shift_minutes(ext))
                for ext in externals
            ]

            # A window starting on a day without work holds no more than the one
            # that starts on the next day with some.
            own = self._own_by_ord[employee_id]
            for anchor in {o for o, _ in external_ord} | set(own):
                terms = [
                    v * self._minutes[sid]
                    for o in range(anchor, anchor + 7)
                    for sid, v in own.get(o, [])
                ]
                fixed = sum(m for o, m in external_ord if anchor <= o < anchor + 7)
                self.model.Add(sum(terms) + fixed <= cap_minutes)

    def _add_average_hours_constraints(self):
        """
        HARD: the average weekly hours over any run of `weeks` weeks. Mirrors
        averageHours.ts, where the rule is defined; `counted` holds the minutes
        of everything but this problem's own shifts.

        Work from other periods can exceed the limit on its own. That is no
        reason to fail: the room left is then zero, and only the days that
        share a window with it stay empty.
        """
        if not self._shifts_by_ord:
            return
        first, last = min(self._shifts_by_ord), max(self._shifts_by_ord)

        for employee_id, employee in self._each_employee():
            weekly_cap = employee.get('max_hours_per_week')
            for limit in employee.get('average_hours') or []:
                length = 7 * limit['weeks']
                counted = {
                    datetime.strptime(date, '%Y-%m-%d').toordinal(): minutes
                    for date, minutes in limit['counted'].items()
                }
                # Windows holding the same days of this schedule differ only in
                # the work around it, so the one with the most of it decides.
                heaviest: Dict[Tuple[int, int], float] = {}
                start = first - length + 1
                fixed = sum(counted.get(o, 0) for o in range(start, start + length))
                while start <= last:
                    days = (max(start, first), min(start + length - 1, last))
                    heaviest[days] = max(fixed, heaviest.get(days, fixed))
                    fixed += counted.get(start + length, 0) - counted.get(start, 0)
                    start += 1

                for (lo, hi), fixed in heaviest.items():
                    # Same tolerance as exceedsHours in shiftTime.ts.
                    room = max(0, math.floor(limit['hours'] * limit['weeks'] * 60 - fixed + 1e-6))
                    terms = [
                        (v, self._minutes[sid])
                        for o in range(lo, hi + 1)
                        for sid, v in self._own_by_ord[employee_id].get(o, [])
                    ]
                    # The weekly cap often keeps a window within the average by
                    # itself, and such a constraint only slows the solver down.
                    most = sum(minutes for _, minutes in terms)
                    if weekly_cap:
                        weeks = math.ceil((hi - lo + 1) / 7)
                        most = min(most, weeks * self._cap_minutes(weekly_cap))
                    if most > room:
                        self.model.Add(sum(v * minutes for v, minutes in terms) <= room)

    def _day_worked_indicators(self, employee_id: str) -> Dict[int, object]:
        """
        Per-day "is this person working" indicator, over the whole span.

        Built over every ordinal of the schedule and of the external work rather
        than only days that have shifts, because a gap day is meaningful: it
        breaks a run of worked days and contributes to a rest block. A `1` is
        fixed external work, a `0` is a day this employee cannot be working, and
        a BoolVar is a day the solver decides.

        Cached per employee: the consecutive-days cap and the rest-block goal
        both need exactly this, and building it twice would create two
        independent sets of variables describing the same fact — which CP-SAT
        would then have to reconcile through the assignment variables rather
        than knowing they are the same thing.
        """
        cached = self._day_worked_cache.get(employee_id)
        if cached is not None:
            return cached

        own = self._own_by_ord[employee_id]
        external_ords = {
            datetime.strptime(ext['date'], '%Y-%m-%d').toordinal()
            for ext in self.external_by_employee.get(employee_id, [])
        }

        all_ords = set(self._shifts_by_ord) | external_ords | set(self._span)
        if not all_ords:
            self._day_worked_cache[employee_id] = {}
            return {}

        day_worked: Dict[int, object] = {}
        for o in range(min(all_ords), max(all_ords) + 1):
            if o in external_ords:
                day_worked[o] = 1  # fixed external work
            elif o in own:
                var = self.model.NewBoolVar(f'worked_e{employee_id}_o{o}')
                self.model.AddMaxEquality(var, [v for _, v in own[o]])
                day_worked[o] = var
            else:
                # No shift that day, no external work, OR every shift that day
                # is one this employee cannot take (lacks the skill, or booked
                # off). All three mean the same thing here: not worked. Kept
                # apart because `AddMaxEquality` over an EMPTY list is
                # unsatisfiable and would make the whole model INFEASIBLE.
                day_worked[o] = 0

        self._day_worked_cache[employee_id] = day_worked
        return day_worked

    def _add_max_consecutive_days_constraints(self):
        """
        HARD: cap the longest run of consecutive worked calendar days at
        max_consecutive_days. A day counts as worked if the employee is assigned
        any decision shift that day or already holds an external shift that day.
        Mirrors the validator's consecutive-days rule (evaluateCandidate step 7),
        which the old model only expressed as a soft objective penalty.
        """
        for employee_id, employee in self._each_employee():
            max_consec = employee.get('max_consecutive_days')
            if not max_consec:
                continue

            external_ords = {
                datetime.strptime(ext['date'], '%Y-%m-%d').toordinal()
                for ext in self.external_by_employee[employee_id]
            }

            all_ords = set(self._shifts_by_ord) | external_ords
            if not all_ords:
                continue

            day_worked = self._day_worked_indicators(employee_id)
            span_start, span_end = min(all_ords), max(all_ords)
            for start in range(span_start, span_end - max_consec + 1):
                window = [day_worked[o] for o in range(start, start + max_consec + 1)]
                self.model.Add(sum(window) <= max_consec)

    def _calculate_shift_hours(self, shift: Dict) -> float:
        """
        Shift duration in hours, for the `hours` field of the output only,
        rounded to one decimal as the TypeScript shiftHours rounds it.

        No constraint reads this. It used to be `minutes // 60`, and the caps
        were built on it: an 08:00–16:30 shift counted as 8h, so it fit an 8h
        daily cap and five of them fit a 40h week, while the validator — which
        counts 8.5h — rejected both (#834). The caps now use _shift_minutes.
        """
        return round(self._shift_minutes(shift) / 60, 1)

    def _shift_minutes(self, shift: Dict) -> int:
        """
        Minutes worked in a shift, overnight-aware and with its break taken
        out: the unit every cap and fairness are modelled in.

        `<=` and not `<`: a shift whose end equals its start spans a full day,
        matching _abs_bounds and the TypeScript shiftHours. This is the safe
        direction — for a cap, over-counting refuses work that might have been
        allowed, while a zero-length shift would be invisible to every limit.

        Minutes rather than hours because hours are not integral (a 7.5h shift
        is common) and CP-SAT is an integer solver. Truncating to whole hours
        was wrong in both uses: for a cap it admitted work over the limit
        (#834), and for balancing it made half-hours invisible, so someone
        holding many of them looked under-loaded and kept being given more.
        """
        start = self._parse_time(shift['start_time'])
        end = self._parse_time(shift['end_time'])
        if end <= start:
            end += 24 * 60
        return end - start - (shift.get('break_minutes') or 0)

    @staticmethod
    def _cap_minutes(hours: float) -> int:
        """
        A cap in hours as whole minutes, rounded DOWN — the safe direction for
        a ceiling. The epsilon keeps a value such as 7.3h, whose float product
        is 437.99999..., from losing a minute it does have.
        """
        return math.floor(float(hours) * 60 + 1e-9)

    @staticmethod
    def _contract_terms_for(employee: Dict, first: str, last: str) -> Dict:
        """
        The terms of the contract in force on every day from `first` to `last`
        (ISO dates, so they compare as text), or none. Mirrors
        contractTermsFor in constraintValidator.
        """
        for contract in employee.get('contract_terms') or []:
            if contract.get('from', first) <= first and last <= contract.get('to', last):
                return contract
        return {}

    def _daily_budget_hours(self, employee: Dict, date: str) -> float:
        """
        The daily cap of the contract in force on `date`; otherwise the
        historical derived formula. Mirrors constraintValidator, which is the
        authority. One definition for both the constraint and the
        over-commitment diagnosis, which must agree or an employee the
        diagnosis keeps makes the model infeasible.
        """
        return self._contract_terms_for(employee, date, date).get('max_hours_per_day') or max(
            8, employee.get('max_hours_per_week', 40) // 5
        )

    def _fairness_terms(self, scale: int) -> Tuple[List, int]:
        """
        SOFT: balance total workload across employees.

        WHY THIS DID NOT EXIST. The objective maximised coverage and
        preferences and nothing else, so nothing preferred giving eight shifts
        each to two people over twelve to one and four to the other — both
        scored identically, and which came out was an artefact of CP-SAT's
        search order. Meanwhile `/api/reports/fairness` computed and displayed
        a fairness figure, so the system MEASURED and REPORTED an equilibrium
        the solver had never been asked to produce. A planner reading a poor
        number had no lever: re-running changed nothing systematically.

        WHY SPREAD (max - min) AND NOT SQUARED DEVIATION. The textbook fairness
        term penalises squared deviation from the mean, which makes one person
        4 hours over cost more than two people 2 hours over — the shape most
        people mean by "fair". CP-SAT is a linear/integer solver, so squaring
        is not available directly; it would need piecewise-linear
        approximation, which adds variables and a modelling choice (how many
        pieces, where) that is harder to justify than the thing it approximates.
        Minimising `max_load - min_load` is exactly expressible, needs two
        auxiliary variables total, and targets the complaint that actually gets
        raised: the gap between the busiest and least-busy person. Its known
        weakness is indifference to the middle of the distribution — recorded
        here rather than discovered later.

        Employees with no assignments sit at load 0 and pull `min` down, which
        is intended: someone left entirely unused IS an unequal distribution.
        Where there is simply more staff than work the spread is unavoidable
        and this term cannot improve it, so it does no harm either.

        Employees eligible for NO shift are the exception: they are left out of
        the balance rather than counted at 0. Their 0 is not a distribution
        choice the solver made — nothing could be assigned to them — so
        including them would pin `min` at 0 and make the spread a constant the
        term cannot move. That exclusion used to be a `return [], 0` inside
        this loop, which dropped the fairness term for EVERYONE the moment one
        such employee existed: two RNs over six RN shifts split 3/3, and adding
        a colleague without the skill turned it into 6/0 (#839).
        """
        upper = sum(self._shift_minutes(s) for s in self.shifts.values())
        loads = []
        for emp_id, _ in self._each_employee():
            terms = [v * self._minutes[sid] for sid, v in self._own(emp_id)]
            if not terms:
                continue
            load = self.model.NewIntVar(0, upper, f'load_e{emp_id}')
            self.model.Add(load == sum(terms))
            loads.append(load)

        if len(loads) < 2:
            return [], 0  # Nothing to balance.

        max_load = self.model.NewIntVar(0, upper, 'max_load')
        min_load = self.model.NewIntVar(0, upper, 'min_load')
        self.model.AddMaxEquality(max_load, loads)
        self.model.AddMinEquality(min_load, loads)

        spread = self.model.NewIntVar(0, upper, 'load_spread')
        self.model.Add(spread == max_load - min_load)

        # Terms AND their largest possible magnitude, returned together: the
        # caller cannot take one without the other, which is what makes the
        # lexicographic bound impossible to forget.
        return [-spread * scale], upper * scale

    def _preference_terms(self) -> Tuple[List, int]:
        """SOFT: nudge toward preferred shifts and away from avoided ones."""
        weight = int(self.weights.get('employee_preferences', 55.0))
        terms, bound = [], 0
        for (emp_id, shift_id), var in self.assignments.items():
            coefficient = self._get_preference(emp_id, shift_id) * weight
            if coefficient:
                terms.append(var * coefficient)
                # Every soft variable is boolean, so the largest magnitude this
                # contributor can reach is the sum of its absolute coefficients.
                bound += abs(coefficient)
        return terms, bound

    def _surplus_terms(self, fairness_scale: int) -> Tuple[List, int]:
        """
        SOFT: charge for staffing beyond what a shift requires.

        Needed the moment fairness exists. Nothing rewards staffing between
        min_staff and max_staff deliberately — max_staff is a ceiling, not a
        target — but fairness rewards it INDIRECTLY, because adding people
        flattens the load distribution. Observed directly: a 3-shift /
        4-employee fixture went from 6 assignments to 8, buying a perfectly
        even split with two extra shifts of wages. An optimizer that inflates
        payroll to make its own fairness metric look good is exactly the
        "measured but not meaningful" failure fairness was added to fix.

        The weight is DERIVED, not tuned: one extra assignment can improve the
        spread by at most the longest shift's duration, so charging strictly
        more than that per surplus person makes over-staffing never worth a
        fairness gain — while leaving it available when coverage genuinely
        needs it, since shortfall sits at MEDIUM and outranks both.
        """
        if not self.coverage_surplus:
            return [], 0
        longest = max((self._shift_minutes(sh) for sh in self.shifts.values()), default=0)
        scale = longest * fairness_scale + 1
        terms, bound = [], 0
        for surplus, surplus_cap in self.coverage_surplus.values():
            terms.append(-surplus * scale)
            bound += surplus_cap * scale
        return terms, bound

    def _commitment_terms(self, scale: int) -> Tuple[List, int]:
        """
        Reward keeping a published assignment.

        A commitment is something a person arranged their life around, so
        breaking one must never be bought with a preference or a fairness gain
        however many accumulate — which is why this is its own level rather
        than a heavy soft weight. A weight cannot make a lexicographic
        statement.
        """
        terms, bound = [], 0
        for (emp_id, shift_id) in self.pinned:
            var = self._var(emp_id, shift_id)
            if var is None:
                # The pairing is no longer possible — the person lost the skill
                # or booked the day off. Nothing to reward; the diff reports the
                # commitment as broken, which is the honest answer.
                continue
            terms.append(var * scale)
            bound += scale
        return terms, bound

    def _rest_block_terms(self, scale: int) -> Tuple[List, int]:
        """
        SOFT: at least one run of `min_consecutive_days_off` free days per
        rolling 7-day window.

        WHY THIS IS NOT THE CONSECUTIVE-DAYS CAP INVERTED. `max_consecutive_days`
        bounds how long someone works without a break and says nothing about the
        break. Five-on, one-off, five-on, one-off satisfies it completely while
        the person never gets two days together — the difference between "not
        overworked" and "rested", and only the first was modelled.

        WHY A ROLLING 7-DAY WINDOW AND "AT LEAST ONE BLOCK". Requiring EVERY
        rest run to reach the length would forbid a single day off outright,
        which is often fine and sometimes requested. Requiring one block per
        schedule PERIOD is meaningless over a month. One per rolling week is the
        formulation working-time regulations use and what people mean by a
        weekend.

        WHY SOFT. Made hard, an understaffed period becomes unsolvable — and
        refusing to answer is exactly what making coverage a target instead of a
        constraint was meant to stop.

        MODELLING. For each window, a boolean per candidate position of an
        N-day block, true only when every day in it is free; the window is
        satisfied if any position holds. Penalising the unsatisfied windows
        rather than rewarding the satisfied ones keeps the sign consistent with
        the other soft terms, which are all costs.
        """
        terms, bound = [], 0
        if not self._span:
            return terms, bound
        span_start, span_end = self._span
        for employee_id, employee in self._each_employee():
            if not any(c.get('min_consecutive_days_off') for c in employee.get('contract_terms') or []):
                continue

            day_worked = self._day_worked_indicators(employee_id)

            # Only windows that fit entirely inside the schedule are judged, as
            # in restShortfalls: one running past the end would show free days
            # that are really just absence of data. The contract must cover the
            # whole window too.
            for start in range(span_start, span_end - 6 + 1):
                required = self._contract_terms_for(
                    employee,
                    datetime.fromordinal(start).date().isoformat(),
                    datetime.fromordinal(start + 6).date().isoformat(),
                ).get('min_consecutive_days_off')
                if not required:
                    continue
                positions = []
                for offset in range(0, 7 - required + 1):
                    block = [day_worked[start + offset + d] for d in range(required)]
                    # `day_worked` holds either a plain int (a day already
                    # decided: 1 = fixed external work, 0 = cannot be working)
                    # or a BoolVar. They must be told apart by TYPE, not by
                    # comparison: `var == 1` on a CP-SAT variable builds a
                    # linear expression, and evaluating that as a boolean
                    # raises rather than answering.
                    if any(isinstance(d, int) and d == 1 for d in block):
                        continue  # fixed external work — this position cannot be free
                    free = self.model.NewBoolVar(f'rest_e{employee_id}_w{start}_p{offset}')
                    # free == 1 implies every decidable day in the block is off.
                    for d in block:
                        if isinstance(d, int):
                            continue  # constant free day, nothing to constrain
                        self.model.Add(d == 0).OnlyEnforceIf(free)
                    positions.append(free)

                if not positions:
                    continue  # no position can ever be free; nothing to optimise

                satisfied = self.model.NewBoolVar(f'rested_e{employee_id}_w{start}')
                self.model.AddMaxEquality(satisfied, positions)
                # Cost the UNsatisfied window, so the term is a penalty like the
                # others rather than a reward that inflates the objective floor.
                terms.append(-(1 - satisfied) * scale)
                bound += scale

        return terms, bound

    def _is_weekend(self, date: str) -> bool:
        """
        Whether a date falls on a configured weekend day.

        `weekend_days` uses 0 = Sunday, matching JavaScript's `getUTCDay` so the
        validator and this model agree on the same numbers; Python's `weekday()`
        is 0 = Monday, hence the conversion.
        """
        weekend_days = set(self.constraints_config.get('weekend_days', [0, 6]))
        return datetime.strptime(date, '%Y-%m-%d').weekday() in {(d - 1) % 7 for d in weekend_days}

    def _is_night(self, shift: Dict) -> bool:
        """
        Whether a shift overlaps the configured night window.

        OVERLAP, NOT START TIME. A start-time threshold is simpler and wrong at
        the edges: a 22:00-06:00 and a 02:00-10:00 shift are both night work,
        but only the first starts "late". Overlap catches both, and it is the
        definition someone working the shift would recognise.

        Configurable for the same reason as the weekend: what counts as
        unsocial is sector-specific, and hard-coding it would embed one
        workplace's norms in the engine.
        """
        window = self.constraints_config.get('night_window', {'start': '22:00', 'end': '06:00'})
        night_start = self._parse_time(window.get('start', '22:00'))
        night_end = self._parse_time(window.get('end', '06:00'))
        start = self._parse_time(shift['start_time'])
        end = self._parse_time(shift['end_time'])
        if end <= start:
            end += 24 * 60

        # The window usually wraps midnight, so the occurrence that catches an
        # early-morning shift is the one that STARTED THE PREVIOUS DAY — 22:00
        # yesterday through 06:00 today. Forward offsets alone missed
        # 02:00-10:00 entirely, which is the case overlap exists to catch.
        for offset in (-24 * 60, 0, 24 * 60):
            w_start = night_start + offset
            w_end = night_end + offset + (24 * 60 if night_end <= night_start else 0)
            if start < w_end and end > w_start:
                return True
        return False

    def _category_balance_terms(
        self, label: str, matches, scale: int, carried_key: Optional[str] = None
    ) -> Tuple[List, int]:
        """
        SOFT: spread the DAYS on which a category of shift is worked evenly
        across employees.

        WHY ONE PARAMETERISED CONTRIBUTOR AND NOT ONE PER CATEGORY. Weekend
        equity and night equity are the same function with a different
        predicate: group the matching shifts by date, build a per-employee
        load, minimise the spread. Two such terms would be a coincidence;
        three would be a pattern, and copying it a third time would mean three
        places to fix when the mechanism is wrong — which has already happened
        twice in this objective, both times on the lexicographic bound.

        WHY DAYS AND NOT HOURS. The unit is what the person loses. A four-hour
        Sunday shift costs the day either way, and counting hours would let
        someone take every Sunday morning and still look lightly loaded. Two
        matching shifts on one date therefore cost one day, not two.

        Work held on OTHER schedules counts: the evening is gone regardless of
        which schedule took it.

        And so does work from BEFORE this period, through `carried_load`:
        without it, equity was true of each month in isolation and could be
        false of the year, since someone who worked every weekend in March
        started April level with a colleague who worked none. The carried
        values are a normalised deviation from the candidates' average, not raw
        counts — see the TypeScript type for why a count penalises whoever
        joined later — and are non-negative because the spread `max - min` is
        invariant under adding the same constant to every load.
        """
        if len(self.employees) < 2:
            return [], 0  # Nothing to balance.

        matching = {sid for sid, shift in self.shifts.items() if matches(shift)}
        if not matching:
            return [], 0

        upper = len({self._ords[sid] for sid in matching})
        loads = []
        max_fixed = 0
        for emp_id, _ in self._each_employee():
            day_flags = []
            for o, pairs in self._own_by_ord[emp_id].items():
                day_vars = [v for sid, v in pairs if sid in matching]
                if not day_vars:
                    continue
                flag = self.model.NewBoolVar(f'{label}_e{emp_id}_o{o}')
                self.model.AddMaxEquality(flag, day_vars)
                day_flags.append(flag)

            fixed = len({
                ext['date'] for ext in self.external_by_employee.get(emp_id, [])
                if matches(ext)
            })
            if carried_key is not None:
                fixed += (
                    self.employees[emp_id].get('carried_load', {}) or {}
                ).get(carried_key, 0)
            max_fixed = max(max_fixed, fixed)
            load = self.model.NewIntVar(0, upper + fixed, f'{label}_load_e{emp_id}')
            self.model.Add(load == sum(day_flags) + fixed)
            loads.append(load)

        if len(loads) < 2:
            return [], 0

        cap = upper + max_fixed
        most = self.model.NewIntVar(0, cap, f'{label}_max')
        least = self.model.NewIntVar(0, cap, f'{label}_min')
        self.model.AddMaxEquality(most, loads)
        self.model.AddMinEquality(least, loads)
        spread = self.model.NewIntVar(0, cap, f'{label}_spread')
        self.model.Add(spread == most - least)

        return [-spread * scale], cap * scale

    def _rotation_terms(self, scale: int) -> Tuple[List, int]:
        """
        SOFT: charge for keeping an employee on the same shift category for
        too many periods running.

        WHY THIS IS A DIFFERENT PROPERTY FROM `_category_balance_terms`. That
        term minimises the TOTAL spread of category days across employees; it
        can be perfectly balanced while one person still works nights for
        three straight periods and another has the inverse pattern, because a
        spread has no notion of adjacency between periods. This charges
        CONSECUTIVE-PERIOD CONCENTRATION on the same person, independent of
        the running total — see `shiftRotationViolations` in
        constraintValidator.ts, the checker this term mirrors.

        WHY IT ONLY EVER CHARGES, NEVER FORBIDS. Made hard, an organization
        with too few night- or weekend-qualified staff to always rotate
        becomes unsolvable — the same reasoning that keeps every other term in
        this objective soft.

        WHY A BOOLEAN "WORKED THIS PERIOD" AND NOT A DAY COUNT.
        `consecutive_category_periods` is itself a period-level streak count
        (see the field's own comment in types.ts): whether THIS period
        extends it is a yes/no question, so the charge is per employee per
        category, not per day.

        Only employees whose streak already meets or exceeds the threshold
        are considered — for everyone else this period cannot yet be a
        violation, and building a variable for them would be pure overhead.
        """
        # 2, matching constraintValidator.ts's DEFAULT_MAX_CONSECUTIVE_CATEGORY_PERIODS —
        # this file has no module-level constants for the other configurable
        # thresholds either (weekend_days, night_window), so the default lives
        # inline here the same way.
        threshold = self.constraints_config.get('max_consecutive_category_periods', 2)
        categories = (
            ('weekend', lambda sh: self._is_weekend(sh['date'])),
            ('night', self._is_night),
        )

        terms, bound = [], 0
        for emp_id, _ in self._each_employee():
            streaks = self.employees[emp_id].get('consecutive_category_periods', {}) or {}
            for key, matches in categories:
                if streaks.get(key, 0) < threshold:
                    continue

                # Already worked on another schedule this period — a fixed
                # fact, not a decision, so the charge applies unconditionally.
                if any(matches(ext) for ext in self.external_by_employee.get(emp_id, [])):
                    terms.append(-scale)
                    bound += scale
                    continue

                day_vars = [v for sid, v in self._own(emp_id) if matches(self.shifts[sid])]
                if not day_vars:
                    continue  # cannot work the category this period — nothing to charge

                worked = self.model.NewBoolVar(f'rotation_e{emp_id}_{key}')
                self.model.AddMaxEquality(worked, day_vars)
                terms.append(-worked * scale)
                bound += scale

        return terms, bound

    def _labour_cost_terms(self) -> Tuple[List, int]:
        """
        LOWEST: total labour cost, in cents.

        WHY THIS DOES NOT FIT THE constraintValidator.ts CHECKER SHAPE.
        Everything else in the catalogue is measured after the fact — did the
        finished solution obey a rule, or how far did it miss. Cost is a
        PREFERENCE the search should be steered by, not a property to report
        once solving is done, so it can only live inside the objective
        function, and only on the CP-SAT side — the greedy engine has no
        objective to add a term to, so it is not steered by cost at all (the
        same asymmetry that already exists for workload fairness).

        WHY THE LOWEST LEVEL, AND NOT WEIGHTED INTO SOFT. Cost must never
        outrank coverage, a published commitment, or the equity goals already
        in place — always assigning the cheapest eligible person would defeat
        fairness outright, which is exactly the risk of folding it into a
        shared weighted sum. As its own level BELOW everything else, cost can
        only choose BETWEEN solutions that are already equally good on every
        other measure this model has. `_build_objective_function` rescales
        every higher level so this invariant is structural, the same way it
        already is for DISRUPTION and MEDIUM.

        WHY CENTS, AND WHY A MISSING OR ZERO RATE CONTRIBUTES NOTHING.
        `hourly_rate` arrives as a float; CP-SAT coefficients must be
        integers, so the rate is converted to integer cents per hour before
        multiplying by shift minutes, rounding once at the end rather than
        accumulating fractional error per assignment. An employee with no
        rate on record is not treated as free labour — they simply carry no
        cost signal, so the solver's choice among them is undisturbed by this
        term, exactly like `min_days_off_per_period`'s "unstated does not
        mean zero" convention.
        """
        terms, bound = [], 0
        for (emp_id, shift_id), var in self.assignments.items():
            rate = self.employees[emp_id].get('hourly_rate')
            if not rate:
                continue
            cost_cents = round(rate * 100 * self._shift_minutes(self.shifts[shift_id]) / 60)
            if cost_cents <= 0:
                continue
            terms.append(-var * cost_cents)
            bound += cost_cents
        return terms, bound

    def _build_objective_function(self):
        """
        Four lexicographic levels — MEDIUM > DISRUPTION > SOFT > COST —
        emulated on the single scalar CP-SAT optimises.

        WHY LEVELS INSTEAD OF WEIGHTS. Priority expressed as a ratio between
        magnitudes is not a guarantee: at the original coverage-100 /
        preferences-55, two satisfied preferences outweighed one covered seat,
        and whether coverage dominated depended on how many preference terms a
        dataset happened to produce. Every added term made that worse, since
        each addition means re-tuning all the weights together and any tuning
        is valid only for the dataset it was tuned on.

        MEDIUM      coverage shortfall below min_staff.
        DISRUPTION  keeping published assignments.
        SOFT        preferences, workload fairness, surplus-staffing charge,
                    rest blocks, weekend/night equity, category rotation.
        COST        total labour cost — chosen only between solutions already
                    tied on everything above. See `_labour_cost_terms` for why
                    this is a separate, lowest level rather than a SOFT weight:
                    always preferring the cheapest eligible person would defeat
                    the equity goals SOFT already protects.

        HOW THE ORDERING IS ENFORCED, AND WHY IT IS BUILT THIS WAY. Each level
        is scaled strictly above the total magnitude every lower level can
        reach, so no accumulation of lower-level score can buy a single unit of
        a higher one.

        That bound must be PROVEN, not guessed — and getting it wrong is
        silent: the solver returns a schedule with inverted priorities that
        still looks valid. It went wrong twice while this was being built.
        First by deriving the bound from a weight, assuming preferences are
        +1/0/-1 when `_get_preference` returns +/-10, so the ceiling was ten
        times too low and SOFT outranked MEDIUM — the solver left every shift
        empty to satisfy an "avoid" preference. Then by adding the fairness
        term AFTER the bound had been computed, so its magnitude was not
        counted at all, at a far larger scale since a spread in minutes dwarfs
        any preference.

        Both failures had the same cause: the bound was a running total that a
        contributor had to remember to update, in the right order. So the
        invariant is now structural rather than remembered — a contributor is a
        function returning `(terms, bound)`, and `_stack_levels` derives every
        scale from what it is given. Adding a term without its magnitude is not
        something you can forget to do; it is something you cannot express.
        """
        fairness_scale = max(1, int(self.weights.get('workload_fairness', 40.0)))

        # Lowest level first. COST establishes the floor; every level above it
        # is then rescaled to exceed whatever COST alone could total, so no
        # amount of cost saving can ever buy a unit of a higher level.
        cost_terms, cost_bound = self._labour_cost_terms()

        # Each entry is (terms, bound) for one contributor; contributors within
        # a level share it and are simply concatenated.
        soft_terms, soft_bound = [], 0
        for terms, bound in (
            self._preference_terms(),
            self._fairness_terms(fairness_scale),
            self._surplus_terms(fairness_scale),
            # Weighted like fairness: both are quality-of-life goals that must
            # never outrank coverage or a published commitment.
            self._rest_block_terms(fairness_scale),
            # Same weight as the hours fairness: both are equity goals, and
            # neither is obviously more important than the other.
            # Two instances of one mechanism: which hours someone loses, not
            # how many they work. Same weight as the hours fairness — all three
            # are equity goals and none obviously outranks the others.
            self._category_balance_terms(
                'wknd', lambda sh: self._is_weekend(sh['date']), fairness_scale, 'weekend'
            ),
            self._category_balance_terms(
                'night', self._is_night, fairness_scale, 'night'
            ),
            # Same weight again: a rotation streak is a third equity-adjacent
            # goal, distinct from the two above — see _rotation_terms for why
            # it is not a restatement of the spread they minimise.
            self._rotation_terms(fairness_scale),
        ):
            soft_terms.extend(terms)
            soft_bound += bound

        # SOFT sits above COST: rescale every SOFT term (not just its bound) so
        # the accumulated magnitude of the whole level moves with it — the same
        # mistake that once let fairness silently outrank preferences, this
        # time guarded against by scaling the terms themselves rather than
        # trusting a separately-tracked total to stay in step.
        cost_scale = max(1, cost_bound + 1)
        soft_terms = [term * cost_scale for term in soft_terms]
        soft_bound *= cost_scale

        # Every level above SOFT must exceed SOFT *and* COST combined — COST is
        # summed into the final objective independently (it is its own level,
        # not folded into `soft_terms`), so a bound that only accounted for the
        # rescaled SOFT total was short by exactly `cost_bound`. Missing this
        # reintroduced the exact failure this whole mechanism exists to
        # prevent: a real fixture left a shift unstaffed because leaving it
        # empty scored better than paying a below-margin cost to fill it.
        soft_and_cost_bound = soft_bound + cost_bound

        # DISRUPTION sits above SOFT+COST: its unit scale must exceed both.
        disruption_terms, disruption_bound = self._commitment_terms(soft_and_cost_bound + 1)

        # MEDIUM sits above all three.
        medium_scale = soft_and_cost_bound + disruption_bound + 1

        objective_terms = []
        # Minimise unstaffed seats, so negate to fit the maximisation.
        for shortfall in self.coverage_shortfall.values():
            objective_terms.append(-shortfall * medium_scale)
        # A shift can be fully staffed and still have nobody qualified: a
        # different problem with a different fix, at the same level of concern.
        for shortfall in self.qualified_shortfall.values():
            objective_terms.append(-shortfall * medium_scale)
        objective_terms.extend(disruption_terms)
        objective_terms.extend(soft_terms)
        objective_terms.extend(cost_terms)

        # Note: consecutive-days is a HARD constraint
        # (_add_max_consecutive_days_constraints), so it is not expressed as a
        # soft penalty here — that would be redundant and could only ever
        # discourage solutions the hard constraint already forbids.

        self.model.Maximize(sum(objective_terms))

    # A conservative limit, one bit below int64: an instance whose bound falls
    # between 2^62 and 2^63, which CP-SAT might still accept, degrades to
    # greedy too. Accepted because a false refusal costs a signalled draft,
    # while a missed overflow costs an empty or silently mis-ranked schedule.
    _MAX_OBJECTIVE_MAGNITUDE = 2 ** 62

    def _check_objective_magnitude(self):
        """
        Raise when the objective's worst-case magnitude would overflow.

        WHY THIS CAN HAPPEN. `_build_objective_function` stacks its levels as
        multiplied big-M scales, so coefficients grow with the PRODUCT of every
        level's bound, and on a large enough instance (more staff, a longer
        period, higher rates) the worst-case objective magnitude reaches 64
        bits. 100 employees over six weeks at 8 shifts a day already sits near
        2^60, so the margin is a few bits, not orders of magnitude.

        WHY IT MUST BE CAUGHT HERE. Neither failure it produces is loud. With
        integer coefficients whose sum overflows, Solve() returns MODEL_INVALID
        with no assignments and no reason — which the Node wrapper once read
        as a finished, empty schedule (#811). With a coefficient that no longer
        fits int64, the Python wrapper quietly switches to a floating-point
        objective: above 1e20 that is MODEL_INVALID again, below it the solve
        "succeeds" on doubles too coarse to keep the levels apart — the same
        inverted priorities the docstring above warns about, but undetectable.
        Raising sends the run through the ERROR protocol in main() instead:
        exit 2, the reason in the JSON, and the Node wrapper's signalled greedy
        fallback.

        WHY A BOUND READ FROM THE MODEL, NOT model.Validate(). Validate() does
        catch the integer case, but accepts the floating-point one, which only
        fails at Solve() — or does not fail at all. Reading the bound back from
        the built proto covers both, and it is derived from what was actually
        built rather than tracked alongside it, so it cannot drift from the
        objective the way the level bounds once did.

        Fixing the overflow itself means solving the levels as lexicographic
        stages (optimise one, fix it as a constraint, optimise the next) — a
        redesign of the objective, deliberately not attempted here.
        """
        proto = self.model.Proto()
        floating = proto.HasField('floating_point_objective')
        objective = proto.floating_point_objective if floating else proto.objective
        magnitude = 0
        # Indexed rather than zipped, for the same B905 / Python 3.8 reason as
        # the consecutive-days scan above.
        for i, coeff in enumerate(objective.coeffs):
            domain = proto.variables[objective.vars[i]].domain
            magnitude += abs(coeff) * max(abs(domain[0]), abs(domain[-1]))
        # Two messages for the two shapes, so a planner (and a test) can tell
        # which one fired.
        if floating:
            raise ValueError(
                f'Objective coefficients exceed 64 bits, so ortools built a floating-point '
                f'objective (magnitude {magnitude:.3g}) that cannot rank the stacked '
                f'objective levels exactly; the instance is too large for them'
            )
        if magnitude >= self._MAX_OBJECTIVE_MAGNITUDE:
            raise ValueError(
                f'Objective magnitude {magnitude:.3g} would overflow CP-SAT\'s 64-bit '
                f'arithmetic (limit {self._MAX_OBJECTIVE_MAGNITUDE:.3g}); the instance '
                f'is too large for the stacked objective levels'
            )

    def _get_preference(self, employee_id: str, shift_id: str) -> int:
        """
        Get preference score for employee-shift pair.
        Similar to PoliTO's correlation values.
        """
        if employee_id not in self.preferences:
            return 0
        
        emp_prefs = self.preferences[employee_id]
        
        # Check if shift is in preferred list
        if shift_id in emp_prefs.get('preferred_shifts', []):
            return 10
        
        # Check if shift is in avoid list
        if shift_id in emp_prefs.get('avoid_shifts', []):
            return -10
        
        return 0  # Neutral

    def solve(self, time_limit_seconds: float = 300) -> Dict:
        """
        Solve the CP-SAT model and return solution.

        Args:
            time_limit_seconds: Maximum time to spend searching — what is left
                of the caller's budget once the model is built (see
                solve_time_budget)

        Returns:
            Dictionary with solution and statistics
        """
        print(f"Solving with CP-SAT (time limit: {time_limit_seconds:.1f}s)...", file=sys.stderr)
        
        solver = cp_model.CpSolver()
        solver.parameters.max_time_in_seconds = time_limit_seconds
        # Must stay False: the --stdout contract is a single pure-JSON document
        # on stdout, and CP-SAT's search log would otherwise interleave with it
        # and break the caller's JSON.parse (both the Node wrapper and the
        # parity suite). Diagnostic prints in this script all target stderr.
        solver.parameters.log_search_progress = False

        # CP-SAT runs its parallel portfolio only when asked. Unset, the solve
        # is effectively single-threaded and leaves every other core idle for
        # up to the full time limit.
        #
        # WHY BOUNDED RATHER THAN os.cpu_count(). This runs as a child process
        # under a BullMQ worker, itself alongside the API in a container that
        # usually has a CPU quota. Grabbing every visible core would have the
        # solver compete with the request path it is supposed to stay out of,
        # and `os.cpu_count()` reports the HOST's cores inside a container, not
        # the quota — so "all cores" can be a large overcommit. Eight is enough
        # for the portfolio's diversity to pay off while leaving headroom.
        #
        # Worth stating what this costs: the portfolio is NON-DETERMINISTIC
        # across runs, so the same input can yield different equally-optimal
        # schedules. The parity suite is unaffected because it asserts the
        # VALIDITY of the output against the canonical constraints, never a
        # specific assignment set — a property that was already required for
        # the two engines to be compared at all.
        workers = int(os.environ.get('OPTIMIZATION_SEARCH_WORKERS', '0'))
        if workers <= 0:
            workers = min(8, os.cpu_count() or 1)
        solver.parameters.num_search_workers = workers
        print(f'Search workers: {workers}', file=sys.stderr)
        
        status = solver.Solve(self.model)
        
        result = {
            'status': self._status_to_string(status),
            'objective_value': solver.ObjectiveValue() if status in [cp_model.OPTIMAL, cp_model.FEASIBLE] else None,
            'solve_time_seconds': solver.WallTime(),
            'assignments': [],
            # Always reported, including on a successful run: an employee left
            # out because they are already over their limit is something the
            # planner must see, not a detail of how the solve went.
            'over_committed_employees': self.over_committed,
            'statistics': {
                'num_branches': solver.NumBranches(),
                'num_conflicts': solver.NumConflicts(),
                'is_optimal': status == cp_model.OPTIMAL
            }
        }
        
        # Extract solution if found
        if status in [cp_model.OPTIMAL, cp_model.FEASIBLE]:
            objective, bound = solver.ObjectiveValue(), solver.BestObjectiveBound()
            result['objective_bound'] = bound
            # CP-SAT's own relative gap: 0 once the optimum is proven.
            result['optimality_gap'] = abs(bound - objective) / max(1.0, abs(objective))
            result['assignments'] = self._extract_solution(solver)
            result['statistics']['total_assigned_shifts'] = len(result['assignments'])
            result['statistics']['coverage_stats'] = self._calculate_coverage_stats(result['assignments'])
        
        return result
    
    def _status_to_string(self, status: int) -> str:
        """Convert solver status to string."""
        status_map = {
            cp_model.OPTIMAL: 'OPTIMAL',
            cp_model.FEASIBLE: 'FEASIBLE',
            cp_model.INFEASIBLE: 'INFEASIBLE',
            cp_model.MODEL_INVALID: 'MODEL_INVALID',
            cp_model.UNKNOWN: 'UNKNOWN'
        }
        return status_map.get(status, 'UNKNOWN')
    
    def _extract_solution(self, solver: cp_model.CpSolver) -> List[Dict]:
        """Extract assignment solution from solver."""
        assignments = []
        
        for (emp_id, shift_id), var in self.assignments.items():
            if solver.Value(var) == 1:
                shift = self.shifts[shift_id]
                assignments.append({
                    'employee_id': emp_id,
                    'shift_id': shift_id,
                    'date': shift['date'],
                    'start_time': shift['start_time'],
                    'end_time': shift['end_time'],
                    'hours': self._calculate_shift_hours(shift)
                })
        
        return assignments
    
    def _calculate_coverage_stats(self, assignments: List[Dict]) -> Dict:
        """Calculate coverage statistics for the solution."""
        # Count assignments per shift
        shift_counts = {}
        for assignment in assignments:
            shift_id = assignment['shift_id']
            shift_counts[shift_id] = shift_counts.get(shift_id, 0) + 1
        
        # Calculate stats
        total_shifts = len(self.shifts)
        fully_covered = sum(1 for s_id, shift in self.shifts.items() 
                          if shift_counts.get(s_id, 0) >= shift.get('min_staff', 1))
        
        # Per-shift shortfall, so a partially staffed schedule is VISIBLY
        # partial rather than looking complete. This is the reporting half of
        # making coverage a target instead of a hard constraint: the solver no
        # longer refuses to answer when the staff are insufficient, so the
        # answer has to say where it fell short and by how much. Without it a
        # caller cannot distinguish "fully staffed" from "the best we could
        # do", which is the failure mode that makes a draft get published.
        understaffed = []
        total_missing = 0
        for shift_id, shift in self.shifts.items():
            min_staff = shift.get('min_staff', 1)
            missing = min_staff - shift_counts.get(shift_id, 0)
            if missing > 0:
                total_missing += missing
                understaffed.append({
                    'shift_id': shift_id,
                    'date': shift.get('date'),
                    'required': min_staff,
                    'assigned': shift_counts.get(shift_id, 0),
                    'missing': missing,
                })

        return {
            'total_shifts': total_shifts,
            'fully_covered_shifts': fully_covered,
            'coverage_percentage': (fully_covered / total_shifts * 100) if total_shifts > 0 else 0,
            'understaffed_shifts': understaffed,
            'total_missing_staff': total_missing,
        }


MIN_SOLVE_SECONDS = 1.0


def solve_time_budget(total_seconds: float, elapsed_seconds: float) -> Optional[float]:
    """
    Seconds left for the search once reading the input and building the model
    have taken `elapsed_seconds` of the caller's `total_seconds`, or None when
    less than MIN_SOLVE_SECONDS remain.

    WHY THE SCRIPT SUBTRACTS ITS OWN BUILD TIME. `--time-limit` is the whole
    budget the caller can wait for, and the caller's watchdog kills the process
    at its end. The search limit used to be that same figure, so a run that
    searched to the limit was killed after a build of any length — 25 s at
    40 x 224, more at larger sizes — and degraded to greedy, discarding the
    feasible solution it was about to return (#837). Build time is not
    predictable from outside: it grows with employees x shifts and with how
    many pairings survive eligibility, so a fixed allowance estimated by the
    caller would be wrong at one end of the range or the other. Measured here,
    it is exact.

    `elapsed_seconds` is measured from PROCESS_START, before the ortools
    import — part of what the caller waits for, and the largest fixed cost of
    a small run. Extracting the solution and writing it out happen after the
    search and are not budgeted here: they are what the caller's margin
    (solverTimeLimitSeconds in ScheduleOptimizerORTools.ts) is for.

    Below a second there is nothing useful left to search, so the run reports
    no schedule rather than overrunning the caller's deadline.
    """
    remaining = total_seconds - elapsed_seconds
    return remaining if remaining >= MIN_SOLVE_SECONDS else None


def main():
    """Main entry point."""
    parser = argparse.ArgumentParser(description='Staff Schedule Optimizer using OR-Tools')
    parser.add_argument('input', nargs='?', help='Input JSON file (or use --stdin)')
    parser.add_argument('output', nargs='?', help='Output JSON file (or use --stdout)')
    parser.add_argument('--stdin', action='store_true', help='Read input from stdin')
    parser.add_argument('--stdout', action='store_true', help='Write output to stdout')
    parser.add_argument(
        '--time-limit', type=float, default=300,
        help='Total budget in seconds for building the model AND searching',
    )

    args = parser.parse_args()
    
    # Read input
    if args.stdin:
        problem_data = json.load(sys.stdin)
    elif args.input:
        with open(args.input, 'r') as f:
            problem_data = json.load(f)
    else:
        print("Error: Must provide input file or use --stdin", file=sys.stderr)
        sys.exit(1)
    
    # Create optimizer and solve
    try:
        optimizer = ScheduleOptimizerORTools(
            problem_data, build_deadline=PROCESS_START + args.time_limit - MIN_SOLVE_SECONDS
        )
        try:
            optimizer.build_model()
        except BuildTimeout:
            pass  # solve_time_budget finds no time left and says so below
        # Since process start: interpreter, ortools import, input and build.
        elapsed = time.monotonic() - PROCESS_START
        print(f'Build ended {elapsed:.2f}s after start', file=sys.stderr)
        budget = solve_time_budget(args.time_limit, elapsed)
        if budget is None:
            # UNKNOWN is what CP-SAT itself reports for a limit reached with no
            # solution, and the bridge already treats it as "no schedule".
            result = {
                'status': 'UNKNOWN',
                'error': (
                    f'starting, reading the input and building the model took {elapsed:.2f}s '
                    f'of the {args.time_limit:g}s time limit, leaving no time to search'
                ),
                'assignments': [],
                'over_committed_employees': optimizer.over_committed,
                'statistics': {'is_optimal': False},
            }
        else:
            result = optimizer.solve(time_limit_seconds=budget)
        
        # Write output
        if args.stdout:
            json.dump(result, sys.stdout, indent=2)
        elif args.output:
            with open(args.output, 'w') as f:
                json.dump(result, f, indent=2)
        else:
            print(json.dumps(result, indent=2))
        
        # Exit with appropriate code
        if result['status'] in ['OPTIMAL', 'FEASIBLE']:
            sys.exit(0)
        else:
            sys.exit(1)
            
    except Exception as e:
        error_result = {
            'status': 'ERROR',
            'error': str(e),
            'traceback': __import__('traceback').format_exc()
        }
        
        if args.stdout:
            json.dump(error_result, sys.stdout, indent=2)
        else:
            print(json.dumps(error_result, indent=2), file=sys.stderr)
        
        sys.exit(2)


if __name__ == '__main__':
    main()
