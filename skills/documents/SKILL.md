---
name: documents
description: Create and edit Word .docx documents with python-docx, including styled headings, tables, images, headers and page layout.
---

# Word documents with python-docx

Use this skill when the user asks for a `.docx` file, a Word document, a report,
a letter, a contract draft, or edits to an existing Word file.

## Workflow

1. Confirm the deliverable: file name, audience, approximate length, required
   sections, and whether an existing `.docx` must be edited in place.
2. Check that `python-docx` is available (`python3 -c "import docx"`). If it is
   missing, install it with `python3 -m pip install --user python-docx` rather
   than switching libraries.
3. Write a Python script that builds or edits the document, then run it in the
   workspace. Keep the script in the workspace if the user may want to tweak it.
4. Reopen the saved file with `Document(path)` and print a short verification:
   paragraph count, heading texts, table count, and inline image count. Fix any
   error before reporting success.
5. Report the exact saved path and a one-line summary. Do not claim a file was
   created unless the verification step succeeded.

## Creating a document

- Start with `Document()`. Use the built-in styles (`Title`, `Heading 1`,
  `Heading 2`, `List Bullet`, `List Number`, `Quote`, `Caption`) so the result
  is navigable and theme-aware.
- Set core properties early:
  `doc.core_properties.title`, `.subject`, `.author`, `.keywords`.
- For layout, adjust `section.page_width`, `page_height`, and margins in inches
  or centimetres. Use one unit system consistently.
- Insert paragraphs with `doc.add_paragraph(text, style=...)`. Build richer
  runs with `paragraph.add_run()` and set `.bold`, `.italic`, `.font.size`,
  `.font.name`, and `.font.color.rgb`.
- Add tables with `doc.add_table(rows=..., cols=...)`, apply a built-in table
  style such as `Table Grid` or `Light Grid Accent 1`, and write cells using
  `cell.text` or cell paragraphs. Set column widths on each cell.
- Add page breaks with `doc.add_page_break()` and section breaks with
  `doc.add_section(WD_SECTION.NEW_PAGE)`.
- Add images with `doc.add_picture(path, width=Inches(5.5))`; always supply a
  width so oversized images do not overflow the page. Centre the containing
  paragraph if needed.

## Editing an existing document

- Load with `Document(source_path)` and save to a new path unless the user asked
  to overwrite. Preserve existing styles instead of restyling the whole file.
- To replace text while keeping formatting, iterate runs and update
  `run.text`; avoid assigning `paragraph.text` when the paragraph has mixed
  formatting.
- Remove content with `paragraph._element.getparent().remove(paragraph._element)`.
- Move or clone elements with `copy.deepcopy` only when insertion order matters.

## Headers, footers and page numbers

- Access `section.header.paragraphs[0]` and `section.footer.paragraphs[0]`.
- For a page number field, add a run and insert `PAGE` / `NUMPAGES` field XML
  (`w:fldChar` and `w:instrText`) through `run._r`. Test the file afterwards;
  malformed field XML can make Word repair the document.

## Quality checks

- If the document contains a table of contents, insert a TOC field and tell the
  user to update fields (`Ctrl+A`, `F9`) when opening Word; python-docx cannot
  render page numbers itself.
- Keep text in Unicode; python-docx writes UTF-8 XML. Do not strip non-ASCII
  characters from user content.
- Sanitize file names to a plain `.docx` name inside the workspace; never write
  outside the workspace or follow symlinks.
- If the user supplied template placeholders, fill every one and list any that
  could not be filled.
