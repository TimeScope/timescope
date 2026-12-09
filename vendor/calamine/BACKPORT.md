# Calamine 0.40.0 worksheet allocation limits

Source archive SHA-256 from crates.io
`553a225397137420dc7aac65d854e91063d61a311e642b5ab1ab65e4219418cb`.
Upstream source commit `a1c1191b671a4373c8a4d316f17119b4be789b57`.
This version includes the fix for [RUSTSEC-2026-0628](https://rustsec.org/advisories/RUSTSEC-2026-0628.html)
and follow-up XLS and XLSB parser hardening.

TimeScope checks actual cell extents before allocating dense worksheet ranges
for values or formulas. Each range is limited to 250,001 rows and 512 columns.
XLS has separate cumulative four-million-cell limits for its eager value and
formula ranges, and its reader does not reserve memory from declared dimensions.
XLSX and XLSB each apply a four-million-cell limit per range, and TimeScope's
importer also enforces a cumulative four-million-cell limit for workbook values.
