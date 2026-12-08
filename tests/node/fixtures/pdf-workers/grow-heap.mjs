// A reader whose JS heap grows until the Worker's heap limit stops it (pdf-limits.test.ts).
const keep = [];
for (;;) keep.push(Array.from({ length: 10000 }, (_, i) => ({ i, s: 'x'.repeat(16) })));
