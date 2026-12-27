---
name: research
description: Plan and carry out multi-source research with verified citations, then deliver a Markdown report and a concise summary.
---

# Multi-source research

Use this skill when the user asks for research, a comparison, a briefing, a
market scan, or a report that must be grounded in external sources.

## Plan before searching

1. Restate the question in one sentence and list the 3-5 sub-questions that must
   be answered to satisfy it.
2. Identify the kind of sources that fit: official documentation, peer-reviewed
   studies, government or regulatory data, company filings, or reputable news.
3. Decide the freshness needed. Prefer recent sources for fast-moving topics and
   note publication dates explicitly.

## Gather several sources

- Use multiple independent sources (at least 5 when available) and avoid basing
  a conclusion on a single page or a search snippet.
- Open each page you intend to cite and record its title, publisher, publication
  date if shown, URL, and the specific facts it supports.
- Seek disconfirming evidence and note disagreements instead of smoothing them
  over. Distinguish primary sources from summaries or opinion pieces.
- If a page is paywalled, unreachable, or stale, say so and find a substitute or
  flag the gap. Never invent a URL, quotation, statistic, or date.

## Synthesise carefully

- Keep a small evidence table linking each claim to one or more sources before
  writing prose.
- State uncertainty explicitly. Use phrases like "as of the publication date"
  when facts may change.
- Separate what the sources say from your own analysis or recommendation.
- Watch for duplicate coverage: two articles quoting the same press release are
  one original source, not two.

## Write the report

- Produce a Markdown report with a clear title, an executive summary, key
  findings, detailed analysis, limitations or open questions, and a Sources
  section.
- Cite every factual claim inline with a Markdown link such as
  `[Report title](https://example.com/report)`.
- In the Sources section, list each cited URL once with its title publisher, and
  access date. Only include URLs that were actually retrieved.
- Use tables for comparisons when they make the answer clearer, and keep quotes
  short and attributed.
- Save the report to the requested workspace path (or a safe path under
  `reports/`), using a plain `.md` filename and never writing outside the
  workspace.

## Final reply

Return a concise summary of the findings (roughly 5 bullets or 120 words), note
the main caveats, and include the report path. Do not paste the full report into
the chat reply.
