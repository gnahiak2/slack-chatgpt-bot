---
name: spreadsheets
description: Create and edit Excel .xlsx workbooks with openpyxl, including formulas, formatting, charts, validation and data cleanup.
---

# Spreadsheets with openpyxl

Use this skill when the user asks for an `.xlsx` workbook, a spreadsheet, a
budget, an invoice tracker, a cleaned CSV-to-Excel conversion, or edits to an
existing Excel file.

## Workflow

1. Clarify the sheets, columns, formulas, and deliverable file name. If a source
   file (`.xlsx`, `.csv`, `.tsv`) is provided, inspect its structure first.
2. Ensure `openpyxl` is installed (`python3 -c "import openpyxl"`); if not, use
   `python3 -m pip install --user openpyxl`.
3. Write and run a Python script in the workspace that builds or updates the
   workbook and saves it as a plain `.xlsx` filename.
4. Reopen the saved workbook in read-only mode and verify sheet names, row and
   column counts, and a few cell values. Report the exact path.

## Reading existing workbooks

- Open with `load_workbook(path, data_only=False)` when you need formulas and
  formatting; use `data_only=True` only when you need cached calculated values.
- Note that `data_only=True` returns `None` for formulas never calculated by
  Excel or LibreOffice; do not interpret that as an empty cell.
- Guard against huge files: inspect `wb.sheetnames` and use `ws.iter_rows()` or
  `ws.max_row`/`ws.max_column` before loading every cell into memory.
- Copy data into Python structures for filtering, pivoting, or aggregation, then
  write the result to a new sheet instead of mutating source data in place.

## Building a workbook

- Create or rename sheets with `wb = Workbook()`, `ws = wb.active`,
  `ws.title = "Summary"`, and `wb.create_sheet("Details")`.
- Write a clear header row with bold text, a fill, and frozen panes:
  `ws.freeze_panes = "A2"`. Add an AutoFilter with
  `ws.auto_filter.ref = ws.dimensions` when the table has a header.
- Use real numbers for numeric data, `datetime` objects for dates, and strings
  for identifiers such as invoice numbers. Set number formats on cells
  (`'#,##0.00'`, `'yyyy-mm-dd'`, `'0.0%'`).
- Prefer formulas over hard-coded totals, for example
  `ws["D2"] = "=B2*C2"`. When a column of formulas is needed, write each row's
  formula with relative references instead of relying on autofill.
- Tune column widths from content (`max_len = min(max(len(str(cell))...), 60)`),
  wrap long text, and set row heights only when needed.
- Add charts with `openpyxl.chart` (`BarChart`, `LineChart`, `PieChart`) and
  reference cell ranges with `Reference(ws, min_col=..., min_row=..., max_col=..., max_row=...)`.
- Add data validation with `DataValidation(type="list", formula1='"Open,Closed,Pending"')`
  and attach it to the intended range.

## Handling untrusted data

- Cells whose text starts with `=`, `+`, `-`, or `@` can be interpreted as
  formulas by spreadsheet applications. When importing untrusted text, prefix
  such values with an apostrophe or write them with an explicit string type so
  they cannot trigger formula injection.
- Never evaluate user-provided formulas or macros. Open `.xlsx` with `keep_vba=False`
  unless the user explicitly requires macro preservation, and never enable macros.
- Reject or strip path separators from output file names; write only inside the
  workspace.

## Formatting and polish

- Use a small, consistent palette: one header fill, one accent fill for totals,
  light borders or a built-in table style. Avoid dozens of colours.
- Align numbers right and text left; make headers bold and wrapped.
- Rename sheets to short descriptive names (avoid default `Sheet`/`Sheet1` when
  there is meaningful content) and keep them in a logical order.
- If converting CSV, preserve leading zeros by keeping ID columns as text, and
  handle UTF-8 BOMs and delimiter detection explicitly.

## Verification

After saving, reopen the workbook and confirm there are no errors, the expected
sheets exist, formulas are present where intended, and the file is non-empty.
Mention any formulas whose calculated values require opening the file in Excel
or LibreOffice to refresh.
