# Performance and scalability

How fast the schedule engines and the API are, how large an organization they
carry, and which part gives way first. Measured in December 2026. How each
figure is taken is in [`solver-scaling/methodology.md`](solver-scaling/methodology.md)
and [`load/methodology.md`](load/methodology.md).

## Short answers

- **Greedy engine:** 28 days for 1000 people in 1.2 s, for 10 000 people in 28 s.
- **CP-SAT, default 5 minute budget:** proves the optimum up to 2000 people for
  7 days, and up to 50 people for 28 days. It fills every required place up to
  500 people for 28 days. Over about 1000 people the greedy result is used.
- **API:** about 320 requests a second with 5000 people and three years of
  history, on 24 cores for the whole stack.
- **First limit:** one backend uses one core and stops at about 280 requests a
  second. From the second backend on, the limit is MySQL. More than two
  backends add nothing on this machine.
- **Correctness under load:** no double booking, no lost write and no approval
  decided twice, in any of the twelve runs.

## Engines

8 cores for CP-SAT (Xeon Gold 6526Y, 8 search workers). One run is one
department's planning period. "Places" are the seats `min_staff` requires.
No run broke a hard constraint.

### Greedy

Commit 45fc3e50, median of 3 instances. The engine uses one core. Every
required place is filled in every row.

| People | 7 days | 28 days | 56 days |
|---:|---:|---:|---:|
| 100 | 0.03 s | 0.12 s | 0.29 s |
| 1 000 | 0.24 s | 1.2 s | 3.2 s |
| 2 000 | 0.56 s | 2.8 s | 7.5 s |
| 5 000 | 1.9 s | 9.2 s | not run |
| 10 000 | 6.2 s | 27.9 s | not run |

Before #1344 and #1346, 28 days took 65 s for 1000 people and 293 s for 2000,
and 83 % of the places were filled.

### CP-SAT

Commit 3f857f77, median of 2 instances, default limits.

| People | Days | Time | Outcome | Places filled | Peak memory |
|---:|---:|---:|---|---:|---:|
| 500 | 7 | 36 s | optimal | 100 % | 0.7 GB |
| 1 000 | 7 | 55 s | optimal | 100 % | 1.2 GB |
| 2 000 | 7 | 138 s | optimal | 100 % | 2.3 GB |
| 5 000 | 7 | 274 s | greedy | 99.8 % | 5.0 GB |
| 10 000 | 7 | 280 s | greedy | 99.9 % | 9.7 GB |
| 50 | 28 | 29 s | optimal | 100 % | 0.5 GB |
| 100 | 28 | 271 s | feasible | 100 % | 0.8 GB |
| 500 | 28 | 272 s | feasible | 100 % | 2.9 GB |
| 1 000 | 28 | 274 s | feasible | 93.6 % | 4.7 GB |
| 2 000 | 28 | 279 s | greedy | 77 % | 8.0 GB |
| 5 000 | 28 | 293 s | greedy | 77 % | 16.7 GB |
| 10 000 | 28 | 320 s | greedy | 77 % | 8.2 GB |

"Feasible" is a legal schedule whose optimality was not proven in time. In the
"greedy" rows CP-SAT found nothing in time and the run is marked as degraded.
This commit predates #1346: the greedy engine alone now fills all the places
where these rows show 77 %. The degraded CP-SAT runs were not repeated after it.

Set `OPTIMIZATION_ENGINE=greedy` for departments of more than 1000 people
planned four weeks at a time: the result is the same or better, in seconds.

## API

Commit a9e04949, 24 cores and 64 GB of a Xeon Gold 5315Y node, shared by nginx,
the backends, Redis, MySQL (8 GB buffer pool) and k6. Each run lasts 3 minutes.
A session is a person who never stops: it does something, waits 0.3 s on
average and goes on. All sessions together make the mix of
`load/k6/load.js`: most of them employees, some managers, one administrator.

### Size of the database

One backend, 40 sessions, three years of history (the demo has a few weeks).

| Data | Assignments | Requests/s | Reads p50 | p95 | p99 | MySQL cores |
|---|---:|---:|---:|---:|---:|---:|
| Demo | not counted | 321 | 18 ms | 93 ms | 171 ms | 5.5 |
| 1 000 people | 0.9 M | 277 | 36 ms | 174 ms | 518 ms | 9.7 |
| 5 000 people | 4.3 M | 179 | 98 ms | 348 ms | 690 ms | 8.2 |
| 10 000 people | 8.2 M | 245 | 33 ms | 239 ms | 811 ms | 13.9 |

No errors and no timeouts. The row of 10 000 people is flattered: 10 % of its
reads are the list of all schedules, refused because it passes 5000 rows
(#1351), and a refusal is cheaper than an answer. With 5000 people the same list
is still answered, and one backend spends its whole core on lists of that size.

### Number of backends

5000 people and three years of history.

| Backends | Sessions | Requests/s | Reads p50 | p95 | Errors | Cores per backend | MySQL cores |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 40 | 179 | 98 ms | 0.35 s | 0 | 1.10 | 8.2 |
| 1 | 160 | 284 | 437 ms | 0.69 s | 1665 | 0.98 | 13.0 |
| 2 | 160 | 311 | 386 ms | 0.97 s | 0 | 0.72 | 16.7 |
| 2 | 320 | 270 | 965 ms | 2.6 s | 0 | 0.62 | 13.3 |
| 4 | 160 | 314 | 96 ms | 1.4 s | 0 | 0.42 | 19.5 |
| 4 | 320 | 327 | 75 ms | 3.4 s | 0 | 0.40 | 19.4 |
| 4 | 640 | 302 | 1345 ms | 5.4 s | 0 | 0.41 | 19.9 |
| 8 | 320 | 309 | 154 ms | 4.1 s | 0 | 0.23 | 20.7 |
| 8 | 640 | 322 | 186 ms | 7.4 s | 0 | 0.24 | 20.8 |

- One backend is one Node.js thread. At 160 sessions it is full, and the queue
  for its database connections overflows: the 1665 errors, answered 500 at this
  commit and 503 since #1360.
- With two or more backends the requests a second stay between 270 and 330
  whatever is added. MySQL has almost all the cores the others leave.
- Over the limit nothing fails. Requests wait: the p95 grows with the sessions.

### What it means for an organization

A person opening one page a minute makes about five requests, 0.08 a second.
At that pace 320 requests a second are about 4000 people using the system at
the same moment. This is arithmetic on an assumed pace, not a measurement.

Run two backends, for continuity more than for speed, and give the cores to
MySQL. Keep `DB_POOL_LIMIT` times the number of backends under
`max_connections` (151 in a default MySQL): the pool takes up to 60
connections on a large host.

### Known limits

- Pages that read everything fail above 5000 rows for people who may see the
  whole organization (#1351).
- A read goes on in MySQL after its request has timed out (#1354).
- The dashboard totals and the list of assignments with a missing skill are
  about 40 % of what MySQL runs, sampled with 1000 people (#1364).

## How far to trust these figures

- Each API row is one run of 3 minutes. Differences of 10 % between rows mean
  nothing.
- Everything ran on one machine. MySQL on its own host would give a higher
  limit than the one here, with the network added to each query.
- One node carried other users' jobs on the cores not given to this run.
- Sessions ask what the pages ask, but each page is asked for far more often
  than a person would.
