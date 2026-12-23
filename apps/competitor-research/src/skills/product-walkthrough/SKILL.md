---
name: product-walkthrough
description: "Use when you walk a product's real tasks, take screenshots of each step, and write observations to notes.md. Gives how to walk and take evidence: whole journeys, a record that tells what you experienced from what a source says and what you infer, the ten heuristics as an aid, and severity by effect. What to find out comes from analysis-method."
tools: [Bash, Read, Write]
---

# Walk the tasks

The report is only as good as the notes it comes from. What to find out is `analysis-method`; this is how to walk
and what to record. Walk first, write notes as you go, and write the report from the notes.

## Plan

1. From the user's question and the product's promise (`analysis-method`), choose the real tasks that put it to
   the test, as many as that takes, and join them into one route where they belong together. Use the same tasks
   for every product in the research.
2. Set the same conditions for every product: a new visitor with no history, signed out unless the task needs
   an account, the same window size, on the same day. Note the conditions in `notes.md`.
3. Choose the products and the sources you will read, including public ones about the maker and what others say
   about the product. A pattern needs several products. With two, call a difference a difference.

## Walk whole journeys

- Start each task from the product's front door and finish it, or note exactly where you could not. Judge the
  journey, not single screens: how many steps, what was asked before value arrived, where you hesitated.
- Take a screenshot at every step that changes what the user sees or decides, into `shots/`. Name it for what it
  shows: `<product>-<task>-<nn>.png`. Take a screenshot of the moment, not of a page you reopen later.
- After each step add a line to `notes.md`: what you did, the exact input you gave, what you saw (the exact words
  on the screen, counts, times, cost), what the result turned out to be when you opened it, the screenshot file,
  the URL, the date. This is the record the report and later analysis rely on.
- Time something only when it matters to the question, and say how often you measured it. One run is one run.

## Evidence

- Every judgement carries evidence: a screenshot file, a quoted line with its URL and date. A line of notes is one
  of three kinds, kept apart: **Experienced** (what you did and saw yourself), **Source says** (what the maker or
  another source claims, with where), **Inferred** (what you conclude, naming the grounds). A suggestion may be a
  fourth.
- Say "not assessable" when the evidence cannot carry the call, and why. Layout, density, motion and tone cannot be
  judged from page source or a description. Things you did not do are not findings.
- Describe what the product does, not whether you like it. "Clean", "modern" and "premium" need something
  observable behind them, or leave them out.
- A pattern is something several products share. One product doing something distinctive is a single observation.
  Also look for what none of them does.

## Find problems with the ten heuristics

The ten are an aid for noticing problems, not a label every problem must carry. For each problem you find, note
where it happened, what happened, the evidence, its effect on the user and a severity, and a way to fix it.

1. Visibility of system status
2. Match between the system and the real world
3. User control and freedom
4. Consistency and standards
5. Error prevention
6. Recognition rather than recall
7. Flexibility and efficiency of use
8. Aesthetic and minimalist design
9. Help users recognise, diagnose and recover from errors
10. Help and documentation

Severity is one scale, by the effect on the user: **high** (blocks the task or loses work or money), **medium** (costs
time or makes the user doubt), **low** (cosmetic or rare). Keep problems tied to a task a user actually had, not
to edge cases.

## Leave out

Hiring, SEO and traffic data, and anything not asked for. An overall rating is allowed where `analysis-method`
says so. Prices and plans as the page shows them, with the date, next to what your own use consumed.

## Stay inside the rules

Reach the product, create accounts and stop for the user as `access-product` says. A step you could not do is
noted with the reason and said in the report.

## Attribution

Adapted from the MIT-licensed skills competitive-teardown (alirezarezvani/claude-skills), heuristic-evaluation and
competitive-analysis (Owl-Listener/designer-skills) and competitor-experience-audit (rampstackco/claude-skills),
rewritten for this app. The licence notice is in ATTRIBUTION.md at the root of the app.
