# Lending pool example

A small lending pool to try Riptide on. Its saved Assessment is in
[`.riptide/assessments/001/assessment.md`](.riptide/assessments/001/assessment.md).

## What happens

Ana, Ben, Carla and Dan each deposit 1,000,000 units of collateral at price 100.
Ben and Carla each borrow 70,000,000, which is 70% of their collateral's value.
Then the price falls, and Dan tries to liquidate Ben.

| Price | Ben's limit (75%) | Result |
| ---: | ---: | --- |
| 100 | 75,000,000 | Nothing breaks |
| 95 | 71,250,000 | Nothing breaks |
| 90 | 67,500,000 | Ben owes more than he could borrow. Dan can't liquidate him yet |
| 85 | 63,750,000 | Dan repays Ben's debt in full. The pool loses nothing |
| 75 | 56,250,000 | Same as 85 |
| 65 | 48,750,000 | Ben's collateral doesn't cover his debt and Dan's 5% bonus. The pool is left with about 8,500,000 of bad debt |
| 50 | 37,500,000 | Same, with about 23,500,000 of bad debt |

Each price runs with four seeds. The seeds change what everyone does after the
price falls, so the bad debt varies by up to 50,000.

A Breach at 90 and below is the expected result here. It means the simulation
found the prices where this loan goes bad.

## Run it

You need the [Skill and its prerequisites](../../README.md#install-the-skill),
with Rust installed through [rustup](https://rustup.rs): the simulation uses
Rust 1.97.1, which rustup downloads if it is missing.

1. Build the program and put its IDL where Riptide looks for it:

   ```bash
   cd programs/lending_pool
   cargo build-sbf --tools-version v1.58 --arch v3 -- --locked
   mkdir -p target/idl && cp idl/lending_pool.json target/idl/
   ```

2. Remove the saved Workspace, so the Skill sets everything up itself:

   ```bash
   rm -r .riptide
   ```

3. Open your agent in `programs/lending_pool` and run:

   ```text
   /riptide-assess
   ```

It writes a new `.riptide/`, with its Assessment in `assessments/001`. The agent
may choose other prices and checks than the saved one. `git restore .riptide`
brings the saved one back.

The first run compiles the simulation, which took 9 minutes on a busy laptop and
uses about 800 MB of disk. Later runs take under a minute.

## Check it in CI

The [`riptide-example`](../../.github/workflows/riptide-example.yml) workflow
builds this program on every push, reruns the saved Assessment's own commands and
fails if a figure moves at any price. It uses no agent and no API key. To use it
for your program, copy it, change `PROGRAM` and commit your `.riptide/`.
