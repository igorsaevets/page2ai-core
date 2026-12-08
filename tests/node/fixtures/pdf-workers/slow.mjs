// A reader that answers after 300 ms with one page of text (pdf-limits.test.ts: how many run at once).
import { parentPort } from 'node:worker_threads';
setTimeout(() => {
  parentPort.postMessage({ type: 'done', total: 1, pages: [{ n: 1, text: 'slow fixture text' }], stop: null, title: '', pdfjs: '0.0.0' });
}, 300);
