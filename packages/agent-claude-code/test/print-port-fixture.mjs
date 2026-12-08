import assert from 'node:assert/strict';

export function fixturePrintPort(run, identity = 'ready') {
  return {
    run,
    identity,
    async prepare() { return { readOnly: false }; },
    async recordPreparedInput({ nativeInstructions }) {
      assert.equal(nativeInstructions, 'fixture identity');
    },
    async openProcess({ planId }) {
      assert.ok(planId === 'print-open' || planId === 'print-turn');
      const code = Promise.withResolvers();
      let frozen = false;
      const fixture = this;
      return {
        async *stdoutRecords() {
          if (planId === 'print-open') {
            yield { kind: 'identity', status: fixture.identity };
            code.resolve(0);
            return;
          }
          yield { kind: 'prepared', instructions: 'fixture identity' };
          assert.equal(frozen, true);
          for await (const frame of fixture.run()) {
            if (frame.kind === 'exit') code.resolve(frame.code);
            else yield frame;
          }
        },
        get stdout() {
          const records = this.stdoutRecords();
          return (async function* () {
            for await (const value of records) yield Buffer.from(JSON.stringify(value) + '\n');
          })();
        },
        stderr: [],
        exit: (async function* () { yield { code: await code.promise, signal: null }; })(),
        async writeFrozenInput() { frozen = true; },
        async endInput() {},
        async terminate() { code.resolve(null); },
      };
    },
  };
}
