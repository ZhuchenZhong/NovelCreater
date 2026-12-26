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
