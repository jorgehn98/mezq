// A child that, once it has its input, claims a reply far larger than the caller allows and keeps
// writing: what a parser taken over by its input could do. For the test of runInProcess()'s cap on
// what a child sends back.
process.stdin.resume();
process.stdin.once('end', () => {
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const header = Buffer.alloc(5);
  header[0] = 1;
  header.writeUInt32BE(0xfffffff0, 1);
  process.stdout.write(header);
  const more = () => {
    while (process.stdout.write(chunk));
    process.stdout.once('drain', more);
  };
  more();
});
