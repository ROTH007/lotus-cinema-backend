// The pool must survive an idle-connection error: without a listener Node ends the process on a pool 'error' event. No database needed.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

test('a pool error event (an idle connection closed by the database) is logged and does not end the process', async (t) => {
  let fake;
  class FakePool extends EventEmitter {
    constructor() { super(); fake = this; }
    async connect() { return { release() {} }; }
  }
  require.cache[require.resolve('pg')] = { id: 'pg', filename: require.resolve('pg'), loaded: true, exports: { Pool: FakePool } };
  delete require.cache[require.resolve('./postgres-adapter')];
  const { initPool } = require('./postgres-adapter');
  const logged = [];
  t.mock.method(console, 'error', (...a) => logged.push(a.join(' ')));
  await initPool();
  assert.ok(fake.listenerCount('error') >= 1, 'a listener is attached');
  assert.doesNotThrow(() => fake.emit('error', new Error('Connection terminated unexpectedly')));
  assert.match(logged.join('\n'), /idle connection was closed \(Connection terminated unexpectedly\)/);
  assert.ok(!/postgres:\/\//.test(logged.join('\n')), 'no connection string in the log');
});
