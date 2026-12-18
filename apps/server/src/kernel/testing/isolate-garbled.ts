import { parentPort } from 'node:worker_threads';

// A worker or child that answers like a successful task but with bytes that are no serialized
// value, for the tests that read a garbled result.
const reply = { ok: true, value: new Uint8Array([0xff, 0x0f, 0x63, 0x6f, 0x72, 0x72, 0x75, 0x70, 0x74]) };
if (parentPort) parentPort.postMessage(reply);
else process.once('message', () => process.send?.(reply));
