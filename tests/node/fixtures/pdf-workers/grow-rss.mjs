// A reader whose memory outside the JS heap grows (Buffers), as a Worker's heap limit does not count it.
// It stops growing at 1 GiB so a broken watchdog cannot take the test machine down (pdf-limits.test.ts).
const keep = [];
const timer = setInterval(() => {
  if (keep.length >= 32) { clearInterval(timer); return; }
  keep.push(Buffer.alloc(32 * 1024 * 1024, 1));
}, 20);
setInterval(() => {}, 1000);
