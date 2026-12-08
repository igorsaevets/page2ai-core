// A reader that answers with its own process.execArgv (pdf-limits.test.ts: the host's flags never reach the thread).
import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ type: 'done', total: 1, pages: [{ n: 1, text: `execArgv=${JSON.stringify(process.execArgv)}` }], stop: null, title: '', pdfjs: '0.0.0' });
