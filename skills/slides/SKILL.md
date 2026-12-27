---
name: slides
description: Create and edit PowerPoint .pptx decks with python-pptx, including structured slides, tables, images, notes and speaker-ready layouts.
---

# Presentations with python-pptx

Use this skill when the user asks for a `.pptx` presentation, slide deck,
pitch deck, training slides, or edits to an existing PowerPoint file.

## Workflow

1. Establish audience, goal, slide count, language, and whether a corporate
   template or existing deck must be reused.
2. Verify `python-pptx` is available (`python3 -c "import pptx"`); if missing,
   run `python3 -m pip install --user python-pptx`.
3. Draft the narrative first as a short outline (title plus 3-5 bullets per
   content slide), then write the Python script that renders it.
4. Run the script in the workspace, reopen the saved deck, and print slide
   count, titles, and shape counts as verification.
5. Report the exact saved path and a compact outline of the deck.

## Building a deck

- Use `Presentation()` and set widescreen dimensions:
  `prs.slide_width = Inches(13.333); prs.slide_height = Inches(7.5)`.
- Prefer built-in layouts: layout 0 for title slides and layout 1 for
  title-and-content slides. Check `prs.slide_layouts` indexes when using a
  custom template.
- Fill placeholders through `slide.placeholders` or `slide.shapes.title`; use
  `slide.placeholders[1].text_frame` for the body. Avoid leaving unused
  placeholders empty in the final deck.
- Keep each slide to one idea, at most 5-6 bullets, and about 8-12 words per
  bullet. Put details in speaker notes with
  `slide.notes_slide.notes_text_frame.text = "..."`.
- Control bullet hierarchy with paragraphs and levels:
  `p = tf.add_paragraph(); p.text = "..."; p.level = 1`.
- Adjust font sizes (titles about 32-40 pt, body 18-24 pt) and enable word wrap
  where needed. Check that text frames have enough space for the content.

## Tables, images and charts

- Add tables with `slide.shapes.add_table(rows, cols, left, top, width, height).table`.
  Set column widths, header fill colours, and concise cell text rather than
  paragraphs.
- Add images with `slide.shapes.add_picture(path, left, top, width=..., height=...)`.
  Preserve aspect ratio by providing only one dimension, and keep the image
  inside the slide bounds.
- Add charts from `pptx.chart.data` (`ChartData`, `CategoryChartData`) and
  `slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, ...)`. Keep labels
  readable and avoid more than one chart per slide.
- For native shape decoration, use `add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, ...)`
  with restrained fills and no outline unless intentional.

## Editing an existing deck

- Open with `Presentation(source_path)` and save to a new path unless overwrite
  is requested. Keep the existing slide master and theme.
- To remove a slide, locate its index in `prs.slides._sldIdLst` and drop the
  corresponding entry; verify the resulting order in the saved file.
- To duplicate a slide, copy its shape XML carefully or rebuild it from the
  layout; python-pptx has no direct duplicate API.

## Design and security rules

- Use a consistent accent colour, generous margins, and aligned left edges.
  Avoid dense walls of text and clip-art clutter.
- Use fonts likely available on the user's machine (for example Calibri, Arial,
  or Noto Sans) and keep font sizes at or above 14 pt for body text.
- Treat imported text as untrusted: never run macros, and write files only to a
  safe `.pptx` name inside the workspace. Do not follow symlinks out of it.
- If the user supplies brand colours, convert them to `RGBColor` and apply them
  to titles, accents, and table headers consistently.

## Verification

Reopen the saved presentation and check slide count, that every slide has a
title where expected, that images and charts exist, and that the file size is
reasonable. Mention any placeholder assets the user should replace.
