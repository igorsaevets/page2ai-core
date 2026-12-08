// A reader that writes to its stdout and stderr before it answers (pdf-limits.test.ts: nothing reaches the process's).
import { parentPort } from 'node:worker_threads';
console.log('PDF-WORKER-NOISE on stdout');
console.error('PDF-WORKER-NOISE on stderr');
process.stdout.write('PDF-WORKER-NOISE raw stdout\n');
setTimeout(() => {
  parentPort.postMessage({ type: 'done', total: 1, pages: [{ n: 1, text: 'noisy fixture text' }], stop: null, title: '', pdfjs: '0.0.0' });
}, 50);
