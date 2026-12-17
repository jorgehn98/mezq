import { parentPort } from 'node:worker_threads';

// A worker that answers like a successful task but with bytes that are no serialized value, for
// the test of runIsolated() that reads a garbled result.
parentPort?.postMessage({ ok: true, value: new Uint8Array([0xff, 0x0f, 0x63, 0x6f, 0x72, 0x72, 0x75, 0x70, 0x74]) });
