# Changelog

## Unreleased

- People > Monthly attendance: "present, no work" counts only days still to clear. Days
  with an approved "no work" reason have their own figure and filter.
- Missing work lists a worker who came in on a holiday or off day with nothing recorded.
  Like any missing day, it holds up the farm's payroll check until it is cleared.
- Missing work no longer leaves out an Active worker who still carries an old relieving
  date.

## 1.0.0 (2026-12-23)

### Payroll checks
- Whoever holds a step can acknowledge its issues, including on records they entered
  or approved themselves. The log says when that was the case. One person still cannot
  give both the HR and the GM approval on the same check.
- Two people working on a check at once no longer get errors or log an issue twice.
- The GM's stand-in sees the approve button and gets the email.
- Late work is counted only for people this system pays.
- Work is no longer sent into a period whose Salary Slip is already submitted: it could
  never have been paid. The message says to send it with a later day range.

### Pay
- Correcting a rate, or revaluing, no longer changes an approved payroll check, nor pays
  a day that was set to 0 because the worker was absent.
- Cancelling payments in bulk leaves a refused one as it was.
- A leaver's payment is dated while they were still employed.

### Actuals
- A rejected record can be corrected and sent again. Rejecting asks for the reason.
- Work left out when a plan was closed early can still be finished and submitted.
- An hourly weekend day counts as the full day it is paid as, so Submit unlocks.
- Moving a day from one worker to another after approval goes back to the farm manager.
- A clerk given particular farms records work on those farms only.
- The screen warns before leaving quantities that are not saved.

### Planner, assigner and master plan
- Rejected plans and assignments can be saved as drafts again.
- A plan cannot end up with two live assignments.
- A worker released by mistake can be put back.
- An activity added to an approved master plan can be planned straight away.

### Access and speed
- Every screen's server call needs a desk user holding a Work Management role.
- Indexes on employee and payment for the large tables (added by migrate).
