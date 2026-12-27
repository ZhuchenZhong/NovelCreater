type Run = { left: string; right: string; change: number };

// Align complete paragraphs first, then compare graphemes only within edited
// passages. A wholesale rewrite must not allocate a chapter-sized square table.
export function chapterDiff(left: string, right: string) {
  const runs: Run[] = [];
  let count = 0, budget = 1_000_000;
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  const split = (s: string) => Array.from(segmenter.segment(s), item => item.segment);
  function append(a: string, b: string) {
    if (!a && !b) return;
    const changed = a !== b, last = runs.at(-1);
    if (last && Boolean(last.change) === changed) {
      last.left += a; last.right += b;
    } else runs.push({ left: a, right: b, change: changed ? ++count : 0 });
  }
  function align(a: string[], b: string[], paragraphs: boolean) {
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    const prefix = a.slice(0, start).join(''), suffix = a.slice(endA).join('');
    append(prefix, prefix);
    const edit = (l: string, r: string) => {
      if (paragraphs && l && r) {
        align(split(l), split(r), false);
      } else append(l, r);
    };
    const width = endB - start + 1, size = (endA - start + 1) * width;
    if (start === endA || start === endB || size > budget) {
      // Keep both originals in full even when finer matching exceeds the budget.
      edit(a.slice(start, endA).join(''), b.slice(start, endB).join(''));
    } else {
      budget -= size;
      const lengths = new Uint32Array(size);
      for (let i = endA - 1; i >= start; i--) for (let j = endB - 1; j >= start; j--) {
        const k = (i - start) * width + j - start;
        lengths[k] = a[i] === b[j] ? 1 + lengths[k + width + 1] : Math.max(lengths[k + width], lengths[k + 1]);
      }
      let i = start, j = start, fromA = i, fromB = j;
      while (i < endA && j < endB) {
        if (a[i] === b[j]) {
          edit(a.slice(fromA, i).join(''), b.slice(fromB, j).join(''));
          append(a[i], b[j]); fromA = ++i; fromB = ++j;
        } else {
          const k = (i - start) * width + j - start;
          if (lengths[k + width] >= lengths[k + 1]) i++; else j++;
        }
      }
      edit(a.slice(fromA, endA).join(''), b.slice(fromB, endB).join(''));
    }
    append(suffix, suffix);
  }
  // For short edits a shared blank line is a poor anchor compared with a
  // phrase that moved across the paragraph break.
  if ((left.length + 1) * (right.length + 1) <= budget) align(split(left), split(right), false);
  else align(left.split(/(?<=\n)/u), right.split(/(?<=\n)/u), true);
  return { runs, count };
}

// A single common character can split one Chinese phrase into unrelated
// decisions, e.g. 放进上衣口袋 → 收进挎包内袋. Keep punctuation, whitespace,
// standalone insertions and deletions as independent boundaries.
export function selectionDiff(left: string, right: string) {
  const source = chapterDiff(left, right).runs;
  const runs: Run[] = [];
  let count = 0;
  for (let i = 0; i < source.length; i++) {
    const run = source[i]!, last = runs.at(-1), next = source[i + 1];
    if (!run.change && /^\p{Script=Han}$/u.test(run.left) && last?.change && next?.change &&
        last.left && last.right && next.left && next.right) {
      last.left += run.left + next.left;
      last.right += run.right + next.right;
      i++;
    } else runs.push({ ...run, change: run.change ? ++count : 0 });
  }
  return { runs, count };
}

export function changeExcerpt(runs: Run[], focus: number, before: string, after: string,
                              decisions: Record<number, 'keep' | 'use'> = {}) {
  const at = runs.findIndex(run => run.change === focus);
  if (at < 0) return null;
  const preview = (run: Run) => decisions[run.change] === 'use' ? run.right : run.left;
  const left = before + runs.slice(0, at).map(preview).join('');
  const right = runs.slice(at + 1).map(preview).join('') + after;
  const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  const parts = (s: string) => Array.from(graphemes.segment(s), unit => unit.segment);
  const leading = parts(left.split(/[。！？\r\n]/u).at(-1) ?? '');
  const trailing = parts(right.match(/^[^。！？\r\n]*[。！？]?/u)?.[0] ?? '');
  const prefix = (leading.length > 16 ? '…' : '') + leading.slice(-16).join('');
  const suffix = trailing.slice(0, 16).join('') + (trailing.length > 16 ? '…' : '');
  return { ...runs[at]!, prefix, suffix };
}
