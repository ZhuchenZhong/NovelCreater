import { mkdir, open, readdir, stat, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { NovelStore } from '../core/store.js';
import { DomainError } from '../core/domain.js';
import { buildReadingBundle, summarizeReadingReviews, validateReadingBundle, validateReadingReview, ReadingReviewError, type ReadingBundle } from '../evaluation/reading-review.js';
import { renderReadingHtml } from '../evaluation/reading-html.js';

const help = `独立阅读验收（不调用模型）
导出：npm run reading -- export --database .local/novels.sqlite --project <ID> --from 1 --to 3 --context 2 --out .local/reading-trial
汇总：npm run reading -- summarize --bundle .local/reading-trial/moderator/chapter-0001.json --reviews .local/returned-reviews --out .local/reading-summary.json

导出目录必须尚不存在；只把 reader 中某一个章节目录交给一位读者，同书不要交叉分配。
读者打开阅读页，填写意见并下载 JSON。主持人把同一包的返回文件放入单独目录再汇总。
保存的数据库由标准本地 Store 打开，可能执行兼容迁移；不改变正文、任务状态或发起模型请求。
导出前先固定章节范围与读者分配；这只比较已经接受的章节，不能用来证明总体生成成功率。`;
function args(values: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 0; i < values.length; i += 2) {
    const name = values[i], value = values[i + 1];
    if (!name?.startsWith('--') || !value || value.startsWith('--') || result.has(name)) throw new ReadingReviewError('READING_ARGUMENTS_INVALID');
    result.set(name, value);
  }
  return result;
}
const encode = (data: unknown) => `${JSON.stringify(data, null, 2)}\n`;
async function json(path: string, limit: number, received?: (bytes: number) => void): Promise<unknown> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new ReadingReviewError('READING_FILE_TOO_LARGE');
    // Never read an unbounded growing file, even after the size preflight.
    const bytes = Buffer.alloc(info.size + 1); let offset = 0;
    while (offset < bytes.length) { const part = await file.read(bytes, offset, bytes.length - offset, null); if (!part.bytesRead) break; offset += part.bytesRead; }
    if (offset > info.size) throw new ReadingReviewError('READING_FILE_CHANGED');
    received?.(offset);
    return JSON.parse(bytes.subarray(0, offset).toString('utf8'));
  } finally { await file.close(); }
}
async function main() {
  const [command, ...tail] = process.argv.slice(2);
  if (!command || command === '--help') { process.stdout.write(`${help}\n`); return; }
  const flags = args(tail);
  const requireFlags = (names: string[]) => {
    if (flags.size !== names.length || names.some(key => !flags.has(key))) throw new ReadingReviewError('READING_ARGUMENTS_INVALID');
    return (key: string) => flags.get(key)!;
  };
  if (command === 'export') {
    const get = requireFlags(['--database', '--project', '--from', '--to', '--context', '--out']);
    const database = resolve(get('--database'));
    if (!(await stat(database)).isFile()) throw new ReadingReviewError('READING_DATABASE_MISSING');
    const store = new NovelStore(database);
    let snapshot;
    try { snapshot = store.captureReadingSnapshot(get('--project'), { fromChapter: Number(get('--from')), toChapter: Number(get('--to')), contextChapters: Number(get('--context')) }); }
    finally { store.close(); }
    // Finish constructing all packages before creating the delivery directory.
    const packages = snapshot.pairs.map(pair => {
      const scoped = { ...snapshot, pairs: [pair], jobs: snapshot.jobs.filter(job => job.id === pair.final.jobId) };
      const bundle = buildReadingBundle(scoped);
      return { name: `chapter-${String(pair.chapter).padStart(4, '0')}`, bundle, html: renderReadingHtml(bundle.packet) };
    });
    const out = resolve(get('--out'));
    await mkdir(out); // Explicitly never overwrite an earlier randomized assignment.
    await mkdir(join(out, 'reader')); await mkdir(join(out, 'moderator'));
    await writeFile(join(out, 'moderator', 'snapshot.json'), encode(snapshot), { flag: 'wx' });
    for (const entry of packages) {
      const directory = join(out, 'reader', entry.name);
      await mkdir(directory);
      await writeFile(join(directory, 'reading.html'), entry.html, { flag: 'wx' });
      await writeFile(join(directory, 'input.json'), encode(entry.bundle.packet), { flag: 'wx' });
      await writeFile(join(out, 'moderator', `${entry.name}.json`), JSON.stringify(entry.bundle), { flag: 'wx' });
    }
    await writeFile(join(out, 'README.txt'), `只分发 reader 下的单个章节目录；不要分发整个导出目录。\n同一本书每位评审只看一个比较章，避免前后文揭示版本身份。moderator 仅主持人保留。\n完整创作简报未向读者提供；因此对隐藏设定和长程因果可保留判断。\n样本范围 ${snapshot.range.fromChapter}..${snapshot.range.toChapter}，每章最多 ${snapshot.range.contextChapters} 章真实前文；全部所选章均保留，包括同文。\n首次候选是当前接受稿同一任务的初始版本；修订任务的首次候选可能已经过用户或模型改写，不等于全书最早初稿。\n候选来源 job kind/planningMode、任务账本和版本证据在主持人快照中；账本按整个任务记录，不能归因到 A/B。\n仅代表已接受章节的局部偏好；未接受、失败、取消和未选章节不参与本比较。请在正式试验前固定选样与分配，并单独报告总体任务结果。\n这不会生成文学通过判定。引用核对只验证原句存在。\n`, { flag: 'wx' });
    process.stdout.write(`已导出 ${packages.length} 个独立阅读包。只分发 reader 下的单个章节目录；主持人资料留在 moderator。\n`);
  } else if (command === 'summarize') {
    const get = requireFlags(['--bundle', '--reviews', '--out']);
    const bundle = await json(resolve(get('--bundle')), 64 * 1024 * 1024) as ReadingBundle;
    validateReadingBundle(bundle);
    const folder = resolve(get('--reviews'));
    const entries = (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length || entries.length > 100) throw new ReadingReviewError('READING_REVIEW_COUNT_INVALID');
    let bytes = 0;
    for (const entry of entries) { const size = (await stat(join(folder, entry.name))).size; bytes += size;
      if (size > 1024 * 1024 || bytes > 8 * 1024 * 1024) throw new ReadingReviewError('READING_FILE_TOO_LARGE'); }
    const reviews: unknown[] = []; let actualBytes = 0;
    for (const entry of entries) {
      const review = await json(join(folder, entry.name), 1024 * 1024, count => { actualBytes += count;
        if (actualBytes > 8 * 1024 * 1024) throw new ReadingReviewError('READING_FILE_TOO_LARGE'); });
      validateReadingReview(bundle.packet, review); reviews.push(review);
    }
    const summary = summarizeReadingReviews(bundle, reviews);
    await writeFile(resolve(get('--out')), encode(summary), { flag: 'wx' });
    process.stdout.write(`已核对 ${reviews.length} 份评审，保留每位评审的偏好、分歧和缺评项；没有自动文学通过结论。\n`);
  } else throw new ReadingReviewError('READING_ARGUMENTS_INVALID');
}
main().catch(error => {
  const code = error instanceof DomainError || error instanceof ReadingReviewError ? error.code : 'READING_IO_OR_FORMAT_ERROR';
  process.stderr.write(`${code}：未完成；请检查参数、文件与包是否对应。已有输出不会覆盖。用 --help 查看步骤。\n`);
  process.exitCode = 1;
});
