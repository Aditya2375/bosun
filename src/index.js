// A small in-memory index over the corpus, exposed to the tools. BM25 again, but
// the point of this project is the loop around it, not the ranking.

import { tokenize, queryTerms } from './text.js';

export function buildIndex(docs) {
  const chunks = [];
  for (const doc of docs) {
    const sentences = doc.text.match(/[^.!?]*[.!?]+["')\]]*\s*/g) || [doc.text];
    let buffer = '';
    for (const s of sentences) {
      buffer += s;
      if (buffer.length >= 700) { chunks.push({ docId: doc.id, title: doc.title, text: buffer }); buffer = ''; }
    }
    if (buffer.trim()) chunks.push({ docId: doc.id, title: doc.title, text: buffer });
  }

  const postings = new Map();
  const lengths = new Int32Array(chunks.length);
  let total = 0;
  chunks.forEach((c, i) => {
    const tokens = tokenize(c.text);
    lengths[i] = tokens.length;
    total += tokens.length;
    const local = new Map();
    for (const t of tokens) local.set(t, (local.get(t) || 0) + 1);
    for (const [t, tf] of local) {
      let list = postings.get(t);
      if (!list) { list = new Map(); postings.set(t, list); }
      list.set(i, tf);
    }
  });
  const N = chunks.length;
  const avgdl = total / Math.max(1, N);
  const idf = new Map();
  for (const [t, list] of postings) idf.set(t, Math.log(1 + (N - list.size + 0.5) / (list.size + 0.5)));

  const byChapter = new Map();
  docs.forEach((d) => {
    const mine = chunks.filter((c) => c.docId === d.id);
    const terms = new Map();
    for (const c of mine) for (const t of tokenize(c.text)) terms.set(t, (terms.get(t) || 0) + 1);
    const top = Array.from(terms.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([term, count]) => ({ term, count }));
    byChapter.set(d.id, { id: d.id, title: d.title, chars: d.text.length, chunks: mine.length, topTerms: top });
  });

  const corpusChars = docs.reduce((n, d) => n + d.text.length, 0);

  return {
    size: { chapters: docs.length, chunks: N, chars: corpusChars },
    search(query, limit = 5) {
      const terms = queryTerms(query);
      const scores = new Float64Array(N);
      for (const [term, weight] of terms) {
        const list = postings.get(term);
        if (!list) continue;
        const w = idf.get(term);
        for (const [i, tf] of list) {
          const denom = tf + 1.2 * (1 - 0.75 + 0.75 * (lengths[i] / avgdl));
          scores[i] += weight * w * ((tf * 2.2) / denom);
        }
      }
      const ranked = [];
      for (let i = 0; i < N; i++) if (scores[i] > 0) ranked.push({ i, score: scores[i] });
      ranked.sort((a, b) => b.score - a.score);
      return ranked.slice(0, limit).map(({ i, score }) => ({ ...chunks[i], score }));
    },
    chapterStats(chapter) {
      return byChapter.get(chapter) || null;
    },
    countTerm(term) {
      const terms = queryTerms(term);
      let best = null;
      for (const t of terms.keys()) {
        const list = postings.get(t);
        const count = list ? list.size : 0;
        if (!best || count > best.count) best = { term: t, count };
      }
      return best || { term, count: 0 };
    },
  };
}
