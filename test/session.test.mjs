import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '../src/session-manager.mjs';

test('session IDs are random, unrecognized IDs cannot select another session', () => {
  const manager = new SessionManager({ secure: false });
  const a = manager.getOrCreate();
  const b = manager.getOrCreate();
  assert.notEqual(a.session.id, b.session.id);
  assert.match(a.session.id, /^[A-Za-z0-9_-]{43}$/);
  const invalid = manager.getOrCreate('mirror_sid=chosen-by-user');
  assert.notEqual(invalid.session.id, 'chosen-by-user');
});

test('proxy state is scoped to the fixed route and lost with the process', () => {
  const manager = new SessionManager({ secure: false });
  const one = {}, two = {};
  const a = manager.getOrCreate('', one).session;
  const sid = 'mirror_sid=' + a.id;
  assert.equal(manager.getOrCreate(sid, one).session, a);
  assert.notEqual(manager.getOrCreate(sid, two).session, a);
  assert.notEqual(new SessionManager().getOrCreate(sid, one).session, a);
  assert.equal(Object.hasOwn(a, 'jars'), false);
});
test('destroy invalidates only the selected internal session', () => {
  const manager = new SessionManager();
  const a = manager.getOrCreate().session;
  const b = manager.getOrCreate().session;
  manager.destroy(a.id);
  assert.equal(manager.inspect(a.id), null);
  assert.ok(manager.inspect(b.id));
});
