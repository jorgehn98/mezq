import { serialize } from 'node:v8';
import { parentPort } from 'node:worker_threads';

// A worker or child that answers like a successful task but with bytes that are no serialized
// value, for the tests that read a garbled result. The child speaks runInProcess()'s protocol by
// hand: the started byte once its input is in, then the reply framed by its length.
const reply = { ok: true, value: new Uint8Array([0xff, 0x0f, 0x63, 0x6f, 0x72, 0x72, 0x75, 0x70, 0x74]) };
if (parentPort) parentPort.postMessage(reply);
else {
  process.stdin.resume();
  process.stdin.once('end', () => {
    const payload = serialize(reply);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(payload.length);
    process.stdout.write(Buffer.concat([Buffer.from([1]), length, payload]));
  });
}
