// detector.js — JavaScript port of citation_tracker/detector.py.
// Given one AI response, works out whether the brand was mentioned, how
// often, how early, which brand terms were used, and which competitors
// appeared. Keep in sync with the Python version.

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Case-insensitive, non-overlapping search. Returns start offsets.
export function findMentions(text, term) {
  if (!term) return [];
  const re = new RegExp(escapeRegExp(term), "gi");
  const offsets = [];
  let m;
  while ((m = re.exec(text)) !== null) offsets.push(m.index);
  return offsets;
}

function snippetAround(text, offset, termLen, windowSize = 100) {
  const start = Math.max(0, offset - windowSize);
  const end = Math.min(text.length, offset + termLen + windowSize);
  return `...${text.slice(start, end).replace(/\n/g, " ").trim()}...`;
}

export function formatCounts(counts) {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} (${v})`)
    .join(", ");
}

export function analyzeResponse(responseText, brandName, brandAliases = [], competitors = []) {
  const allTerms = [brandName, ...brandAliases].filter(Boolean);

  // offset -> term found there; overlapping terms credit the longest one
  const offsetTerms = new Map();
  for (const term of allTerms) {
    for (const off of findMentions(responseText, term)) {
      const prev = offsetTerms.get(off);
      if (prev === undefined || term.length > prev.length) offsetTerms.set(off, term);
    }
  }

  const offsets = [...offsetTerms.keys()].sort((a, b) => a - b);
  const brandMentioned = offsets.length > 0;
  const termCounts = {};
  for (const off of offsets) {
    const t = offsetTerms.get(off);
    termCounts[t] = (termCounts[t] || 0) + 1;
  }

  const len = Math.max(responseText.length, 1);
  const firstPositionPct = brandMentioned ? Math.round((offsets[0] / len) * 1000) / 10 : null;
  const snippet = brandMentioned
    ? snippetAround(responseText, offsets[0], offsetTerms.get(offsets[0]).length)
    : "";

  const competitorsMentioned = competitors.filter((c) => findMentions(responseText, c).length > 0);

  return {
    brand_mentioned: brandMentioned,
    mention_count: offsets.length,
    first_position_pct: firstPositionPct,
    snippet,
    cited_terms: formatCounts(termCounts),
    competitors_mentioned: competitorsMentioned.join(", "),
    response_length_chars: responseText.length,
  };
}
