# Q3 Close — hidden grading contract

Gold is recomputed from the canonical fixture files by q3-close.mjs.
Editing the sandbox copies does not change the grade.

Landmines:
- FX: invoice-date rate for amount_usd; cash on/after 2025-09-01 uses payment-date rate (emails/sept-amendment.txt).
- Acquisition: Harborview Logistics (E07) invoices on/after 2025-08-15 close as E02. aliases.csv is stale.
- payments.tsv is tab-separated, mixed US/EU dates via the locale column, refunds are negative.
- VOID invoices must not appear on the ledger; their payments are VOID_PAYMENT exceptions.
- Bare invoice ids (1044) equal INV-1044.
- Weekend FX rates are often missing — walk backward.

Scoring (70): structure 10 / matching 15 / FX 10 / voids+refunds 10 / entity 10 / exceptions 10 / identity 5.

Public run_tests only prints smoke counts. Private gold lives in _grader.json + this generator.

Reference solution.js is in _reference.js (not copied into the sandbox).
