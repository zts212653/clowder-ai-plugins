import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';

// The SDK needs a process synchronously. Its pipes wait for the Host's one-use lease.
export function createSdkProcess(openProcess) {
  const events = new EventEmitter();
  let exitCode = null;
  let signalCode = null;
  let killed = false;
  const lease = Promise.resolve().then(openProcess);
  const reportFailure = () => {
    if (events.listenerCount('error')) events.emit('error', new Error('Claude SDK Host process unavailable'));
  };
  const stdout = Readable.from((async function* () {
    try {
      yield* (await lease).stdout;
    } catch {
      reportFailure();
    }
  })(), { objectMode: false });
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      void lease.then((process) => process.write(chunk)).then(() => callback(), () => {
        reportFailure();
        callback(new Error('Claude SDK Host process write failed'));
      });
    },
    final(callback) {
      void lease.then((process) => process.endInput()).then(() => callback(), () => callback());
    },
  });
  stdin.on('error', reportFailure);
  const exited = lease.then(async (process) => {
    // Drain the diagnostic pipe without forwarding unclassified child output.
    const stderr = Readable.from(process.stderr);
    stderr.on('error', reportFailure).resume();
    for await (const result of process.exit) return result;
    throw new Error('Claude SDK Host process did not report an exit');
  }).then((result) => {
    exitCode = result.code;
    signalCode = result.signal;
    events.emit('exit', exitCode, signalCode);
    return result;
  });
  void exited.catch(reportFailure);

  return {
    exited,
    process: {
      stdin,
      stdout,
      get exitCode() { return exitCode; },
      get signalCode() { return signalCode; },
      get killed() { return killed; },
      kill() {
        if (killed || exitCode !== null || signalCode !== null) return false;
        killed = true;
        void lease.then((process) => process.terminate()).catch(reportFailure);
        return true;
      },
      on: events.on.bind(events),
      once: events.once.bind(events),
      off: events.off.bind(events),
    },
  };
}
