# Treasury policy — last reviewed 12 June 2025

Period: 1 July 2025 through 30 September 2025 inclusive.
Invoices dated outside the period are not in this close.

FX: convert foreign-currency invoices with the rate on the **invoice date**.
If that date is missing from fx_rates.csv, walk backward to the previous
published rate (weekends are often blank).

Matching: apply cash to invoices by invoice id. Vendor-name matching is a
fallback only when the payment has no invoice_ref.

Do not post cash against VOID invoices. DRAFT invoices are not in the close.

USD columns are original-currency amounts multiplied by the chosen FX rate.
paid_usd + open_usd must equal amount_usd on every ledger row.

Exception codes:
- UNMATCHED_PAYMENT
- VOID_PAYMENT
- MISSING_RATE

NOTE: this file is the June handbook. Check emails/ for later amendments.
