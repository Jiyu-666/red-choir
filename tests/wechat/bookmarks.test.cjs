const test = require('node:test');
const assert = require('node:assert/strict');
const { BOOKMARK_STORAGE_KEY, BOOKMARK_STALE_WARNING, listBookmarks, addBookmark,
  removeBookmark, resolveBookmarkForScore } = require('../../miniprogram/subpackages/score/utils/bookmarks.js');

test('bookmarks use one local key, sort by occurrence and creation time, and remove by song and ID', (t) => {
  const storage = new Map();
  t.after(() => { delete global.wx; });
  global.wx = {
    getStorageSync(key) { assert.equal(key, 'dolce_bookmarks_v1'); return storage.get(key); },
    setStorageSync(key, value) { assert.equal(key, 'dolce_bookmarks_v1'); storage.set(key, value); },
  };
  assert.equal(addBookmark({ songId: ' ' }), null);
  const entry = { songId: 'one', revision: 'r1', sourceMeasureId: 'bar-3', measureNumber: '3', partRole: 'A', label: 'Entry' };
  const late = addBookmark({ ...entry, occurrenceIndex: 7, createdAt: 5 });
  const early = addBookmark({ ...entry, id: ' first ', occurrenceIndex: 2, measureIndex0: 1, createdAt: 9 });
  const same = addBookmark({ ...entry, occurrenceIndex: 7, createdAt: 2 });
  addBookmark({ ...entry, songId: 'two' });
  assert.ok(late.id && late.id !== same.id);
  assert.deepEqual(early, { ...entry, id: 'first', occurrenceIndex: 2, measureIndex0: 1, createdAt: 9 });
  assert.deepEqual(listBookmarks('one'), [early, same, late]);
  assert.equal(storage.get(BOOKMARK_STORAGE_KEY).length, 4);
  assert.equal(removeBookmark('two', late.id), false);
  assert.equal(removeBookmark('one', late.id), true);
  assert.deepEqual(listBookmarks('one'), [early, same]);
  assert.equal(listBookmarks().length, 3);
});

test('missing and failing storage APIs are safe', (t) => {
  t.after(() => { delete global.wx; });
  global.wx = {};
  assert.deepEqual(listBookmarks(), []);
  assert.equal(addBookmark({ songId: 'song' }), null);
  assert.equal(removeBookmark('song', 'id'), false);
  wx.getStorageSync = () => [{ songId: 'song', id: 'id' }];
  wx.setStorageSync = () => { throw new Error('full'); };
  assert.equal(addBookmark({ songId: 'song' }), null);
  assert.equal(removeBookmark('song', 'id'), false);
  wx.getStorageSync = () => { throw new Error('unavailable'); };
  assert.deepEqual(listBookmarks(), []);
});

test('structural resolution requires both the source measure and its occurrence after revision', () => {
  const bookmark = { revision: 'r1', sourceMeasureId: 'B', occurrenceIndex: 1 };
  const original = [{ sourceMeasureId: 'A' }, { sourceMeasureId: 'B' }, { sourceMeasureId: 'C' }];
  const exact = { status: 'exact', stale: false, occurrenceIndex: 1, warning: '' };
  const stale = { status: 'stale', stale: true, occurrenceIndex: null, warning: '乐谱已修订，请核对书签位置' };
  assert.equal(BOOKMARK_STALE_WARNING, stale.warning);
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'r1', original), exact);
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'r2', original), exact);
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'r2', [{ sourceMeasureId: 'new' }, ...original]), stale);
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'r2', original.toReversed()), exact);
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'r2', [original[1], original[0], original[2]]), stale);
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'r2', original.slice(0, 1)), stale);
  assert.deepEqual(resolveBookmarkForScore({ revision: 'r1', occurrenceIndex: 1 }, 'r1', original), exact);
  assert.deepEqual(resolveBookmarkForScore({ revision: 'r1', occurrenceIndex: 1 }, 'r2', original), stale);
  assert.deepEqual(resolveBookmarkForScore({ ...bookmark, sourceMeasureId: 'm-6' }, 'r2', [
    { occurrenceIndex: 1, measureIndex0: 6 }, { occurrenceIndex: 0, measure: 1 },
  ]), exact);
});
