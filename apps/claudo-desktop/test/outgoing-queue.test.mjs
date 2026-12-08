import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutgoingQueue } from '../outgoing-queue.mjs';

test('send now moves only the selected message ahead of waiting messages for the same chat', () => {
  const queue = new OutgoingQueue();
  const add = (chat, id) => queue.add(chat, { id, preview: id, attachmentIds: [] });
  add('one', 'next');
  add('two', 'separate');
  add('one', 'priority');
  add('one', 'last');
  assert.equal(queue.prioritize('two', 'priority'), false);
  assert.equal(queue.prioritize('one', 'priority'), true);
  assert.deepEqual(queue.snapshot().one.map((entry) => entry.id), ['priority', 'next', 'last']);
  assert.equal(queue.remove('one', queue.first('one').id).id, 'priority');
  assert.equal(queue.first('one').id, 'next');
  assert.equal(queue.first('two').id, 'separate');
});

test('a waiting attachment is reserved until its message leaves the queue', () => {
  const queue = new OutgoingQueue();
  const first = { id: 'one', preview: 'attachment', attachmentIds: ['file'] };
  queue.add('chat', first);
  assert.equal(queue.hasAttachment('file'), true);
  assert.throws(() => queue.add('other', { ...first, id: 'two' }), /уже используется/);
  assert.equal(queue.remove('chat', 'one'), first);
  assert.equal(queue.hasAttachment('file'), false);
  assert.equal(queue.snapshot().chat, undefined);
});

test('editing holds only the selected entry and preserves its order, attachments and config', () => {
  const queue = new OutgoingQueue();
  const config = { model: 'pinned-model' };
  const draft = { id: 'target', text: 'Original', preview: 'Original', attachmentIds: ['file'], config };
  queue.add('chat', { id: 'earlier', attachmentIds: [], text: 'First' });
  queue.add('chat', draft);
  queue.add('other', { id: 'target', attachmentIds: [], text: 'Elsewhere' });
  assert.equal(queue.beginEdit('chat', 'target', 'token'), 'Original');
  assert.equal(queue.ready('chat').id, 'earlier');
  assert.equal(queue.ready('other').text, 'Elsewhere');
  queue.remove('chat', 'earlier');
  assert.equal(queue.ready('chat'), undefined);
  assert.equal(queue.prioritize('chat', 'target'), false);
  assert.equal(queue.remove('chat', 'target'), undefined);
  assert.equal(queue.finishEdit('other', 'token', { text: 'Wrong chat' }), false);
  assert.equal(queue.finishEdit('chat', 'stale', { text: 'Wrong edit' }), false);
  assert.equal(queue.snapshot().chat[0].editing, true);
  assert.equal(queue.finishEdit('chat', 'token', { text: 'Revised', preview: 'Revised' }), true);
  assert.equal(queue.ready('chat').text, 'Revised');
  assert.equal(queue.ready('chat').config, config);
  assert.equal(queue.hasAttachment('file'), true);
});

test('cancel keeps the original text; abandoning an editor pauses its unsent entry without clearing a prior error', () => {
  const queue = new OutgoingQueue();
  queue.add('chat', { id: 'normal', text: 'Original', preview: 'Original', attachmentIds: [] });
  queue.add('chat', { id: 'command', preview: '/compact', compactFocus: '', attachmentIds: [] });
  assert.equal(queue.beginEdit('chat', 'command', 'wrong'), undefined);
  assert.equal(queue.beginEdit('chat', 'normal', 'cancel'), 'Original');
  assert.equal(queue.finishEdit('chat', 'cancel'), true);
  assert.equal(queue.ready('chat').text, 'Original');
  queue.beginEdit('chat', 'normal', 'abandon');
  queue.abandonEdits();
  assert.equal(queue.ready('chat').text, 'Original');
  assert.match(queue.ready('chat').error, /Редактирование прервалось/);
  assert.equal(queue.finishEdit('chat', 'abandon', { text: 'Stale input' }), false);
  queue.ready('chat').error = 'Prior failure';
  queue.beginEdit('chat', 'normal', 'again');
  queue.abandonEdits();
  assert.equal(queue.ready('chat').error, 'Prior failure');
});
