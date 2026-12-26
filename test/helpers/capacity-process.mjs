import { NovelStore } from '../../dist/core/store.js';
const [path, projectId, label] = process.argv.slice(2), store = new NovelStore(path);
try {
  for (let i = 0; i < 6; i++) store.saveMaterial(projectId, { filename: `${label}-${i}.txt`, title: '并行材料', sourceNote: '', format: 'txt', encoding: 'utf-8',
    purpose: 'research', selected: false, hidden: false, rawBase64: Buffer.from(`${label}𠮷-${i}-` + '门外的雨。'.repeat(100)).toString('base64') });
} finally { store.close(); }
