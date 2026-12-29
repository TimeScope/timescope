# Calamine 0.41.0 worksheet allocation limits

Source archive SHA-256 from crates.io
`a863fe11fe52c6219fa87ebd17ed30b212fd8a2d5275ab20762595417a94bfc6`.
Upstream source commit `9022e357094bf006bb6f66ea040ba362c52c95ce`.
The [0.41.0 release](https://github.com/tafia/calamine/releases/tag/v0.41.0)
hardens XLS and XLSB record and formula parsing and handles malformed XLSX
pivot cache definitions. Its cumulative XLS cell check runs before the
additional TimeScope limits below.

TimeScope checks actual cell extents before allocating dense worksheet ranges
for values or formulas. Each range is limited to 250,001 rows and 512 columns.
XLS has separate cumulative four-million-cell limits for its eager value and
formula ranges, and its reader does not reserve memory from declared dimensions.
XLSX and XLSB each apply a four-million-cell limit per range, and TimeScope's
importer also enforces a cumulative four-million-cell limit for workbook values.

TimeScope also exposes the workbook's date system via `ExcelDateTime::is_1904`.
This read-only accessor lets the importer use Jiff with the original serial,
preserving negative dates and sub-millisecond precision without enabling
Calamine's optional Chrono integration.
