// 预设更新编辑器 · entryGrouping 导入兼容测试，使用合成预设，不包含用户材料。
import assert from 'node:assert/strict';
import test from 'node:test';
import { withImportedPromptGroups } from '../src/features/preset/import-prompt-groups.js';
import { removePresetGroup } from '../src/features/preset/group-delete.js';

function fixture(entries, ids = ['a', 'b', 'c', 'd']) {
  return {
    name: '合成预设',
    prompts: ids.map((identifier, index) => ({ identifier, content: `正文${index}`, enabled: index % 2 === 0 })),
    prompt_order: [{ character_id: 100001, order: ids.map((identifier, index) => ({ identifier, enabled: index % 2 === 0 })) }],
    extensions: { entryGrouping: entries, extra: { retained: true }, baibaiToolkit: { regexGroups: { groups: [] } } },
  };
}
const state = preset => preset.extensions.baibaiToolkit.presetPromptGroups;
const memberMap = preset => state(preset).prompts;

test('ungrouping a converted preset also removes the matching legacy record on the edited copy', () => {
  const first = { id: 'one', memberIdentifiers: ['a'], extra: 'keep in original' };
  const second = { name: '无标识', startIdentifier: 'b', endIdentifier: 'd' };
  const original = fixture({ groups: [first, second], note: 'keep wrapper' });
  const imported = withImportedPromptGroups(original);
  const next = removePresetGroup(imported, 'one').preset;
  const remainingId = state(imported).groups[1].id;
  assert.deepEqual(next.extensions.entryGrouping, { groups: [{ ...second, id: remainingId }], note: 'keep wrapper' });
  assert.deepEqual(original.extensions.entryGrouping.groups, [first, second]);
  const empty = removePresetGroup(next, remainingId).preset;
  assert.deepEqual(empty.extensions.entryGrouping, { groups: [], note: 'keep wrapper' });
  assert.deepEqual(empty.prompts, original.prompts);
  assert.deepEqual(empty.prompt_order, original.prompt_order);
});

test('removing a standard-only group preserves separate legacy groups', () => {
  const original = fixture([{ id: 'legacy', memberIdentifiers: ['a'] }]);
  original.extensions.baibaiToolkit.presetPromptGroups = { groups: [{ id: 'standard' }], prompts: { a: { groupId: 'standard' } } };
  const next = removePresetGroup(original, 'standard').preset;
  assert.deepEqual(next.extensions.entryGrouping, original.extensions.entryGrouping);
  assert.equal(withImportedPromptGroups(next), next);
});

test('an imported group using the reserved ungrouped key retains its members as a distinct group', () => {
  const source = fixture([{ id: '__ungrouped', memberIdentifiers: ['a'] }]);
  const result = withImportedPromptGroups(source);
  const id = state(result).groups[0].id;
  assert.notEqual(id, '__ungrouped');
  assert.equal(memberMap(result).a.groupId, id);
});

test('imports exact explicit members and preserves original objects, content, switches and order', () => {
  const source = fixture([{ id: 'g', name: '分组', memberIdentifiers: ['c', 'a'] }]);
  const snapshot = structuredClone(source);
  const result = withImportedPromptGroups(source);
  assert.notEqual(result, source);
  assert.deepEqual(source, snapshot);
  assert.deepEqual(memberMap(result), { a: { groupId: 'g' }, c: { groupId: 'g' } });
  assert.deepEqual(state(result).groups, [{ id: 'g', name: '分组', order: 0, collapsed: true, enabled: true }]);
  assert.equal(result.prompts, source.prompts);
  assert.equal(result.prompt_order, source.prompt_order);
  assert.equal(result.prompts[0], source.prompts[0]);
  assert.equal(result.extensions.entryGrouping, source.extensions.entryGrouping);
  assert.equal(result.extensions.extra, source.extensions.extra);
  assert.equal(result.extensions.baibaiToolkit.regexGroups, source.extensions.baibaiToolkit.regexGroups);
});

test('existing standard state wins over legacy state, including explicit empty and partial records', () => {
  for (const metadata of [{ groups: [], prompts: {} }, { groups: [{ id: 'new' }], prompts: { b: { groupId: 'new' } } }, {}, { groups: [] }, { prompts: {} }]) {
    const source = fixture([{ id: 'old', memberIdentifiers: ['a'] }]);
    source.extensions.baibaiToolkit.presetPromptGroups = metadata;
    assert.equal(withImportedPromptGroups(source), source);
    assert.equal(state(source), metadata);
  }
});

test('conversion is idempotent and later group edits or deletion never restore the legacy group', () => {
  const result = withImportedPromptGroups(fixture([{ id: 'old', memberIdentifiers: ['a', 'b'] }]));
  assert.equal(withImportedPromptGroups(result), result);
  state(result).groups[0].name = '已改名';
  delete memberMap(result).b;
  assert.equal(withImportedPromptGroups(result), result);
  assert.equal(state(result).groups[0].name, '已改名');
  assert.equal(memberMap(result).b, undefined);
  result.extensions.baibaiToolkit.presetPromptGroups = { groups: [], prompts: {} };
  assert.equal(withImportedPromptGroups(result), result);
  assert.deepEqual(state(result), { groups: [], prompts: {} });
});

test('accepts all known wrapper keys', () => {
  for (const key of ['groups', 'entries', 'entryGroups', 'items']) {
    const result = withImportedPromptGroups(fixture({ [key]: [{ id: 'g', memberIdentifiers: ['a'] }] }));
    assert.deepEqual(memberMap(result), { a: { groupId: 'g' } });
  }
});

test('mixed formats choose explicit members per group and use ranges only for groups without a list', () => {
  const result = withImportedPromptGroups(fixture([
    { id: 'list', memberIdentifiers: ['a', 'c'], startIdentifier: 'a', endIdentifier: 'd' },
    { id: 'range', startIdentifier: 'b', endIdentifier: 'd' },
  ]));
  assert.deepEqual(memberMap(result), { a: { groupId: 'list' }, b: { groupId: 'range' }, c: { groupId: 'list' }, d: { groupId: 'range' } });
});

test('empty or invalid explicit members never fall back to a stale range', () => {
  for (const memberIdentifiers of [[], ['missing'], [null, 1, {}]]) {
    const source = fixture([{ id: 'g', memberIdentifiers, startIdentifier: 'a', endIdentifier: 'd' }]);
    assert.equal(withImportedPromptGroups(source), source);
  }
});

test('ranges respect current effective order and inclusive/exclusive or reversed endpoints', () => {
  const result = withImportedPromptGroups(fixture([
    { id: 'exclusive', startIdentifier: 'd', endIdentifier: 'a', mode: 'EXCLUSIVE' },
    { id: 'inclusive', startIdentifier: 'd', endIdentifier: 'd' },
  ]));
  assert.deepEqual(memberMap(result), { b: { groupId: 'exclusive' }, c: { groupId: 'exclusive' }, d: { groupId: 'inclusive' } });
  const invalid = fixture([{ startIdentifier: 'a', endIdentifier: 'b', mode: 'exclusive' }]);
  assert.equal(withImportedPromptGroups(invalid), invalid);
});

test('injection order has priority over other order nodes and raw prompts order', () => {
  const source = fixture([{ id: 'g', startIdentifier: 'b', endIdentifier: 'd' }]);
  source.prompt_order = [
    { character_id: 100000, order: ['a', 'b', 'c', 'd'] },
    { character_id: '100001', order: ['b', 'a', 'd', 'c'] },
  ];
  assert.deepEqual(Object.keys(memberMap(withImportedPromptGroups(source))), ['b', 'a', 'd']);
});

test('fallback order picks the most matching node when injection order is absent', () => {
  const source = fixture([{ id: 'g', startIdentifier: 'a', endIdentifier: 'd' }]);
  source.prompt_order = [{ character_id: 1, order: ['a'] }, { character_id: 2, order: ['d', 'c', 'a'] }];
  assert.deepEqual(Object.keys(memberMap(withImportedPromptGroups(source))), ['d', 'c', 'a']);
});

test('invalid members are removed, duplicate members are assigned once and first overlapping group wins', () => {
  const result = withImportedPromptGroups(fixture([
    { id: 'first', memberIdentifiers: ['b', 'b', 'unknown', null, { identifier: 'c' }] },
    { id: 'second', memberIdentifiers: ['b', 'c'] },
    { id: 'empty', memberIdentifiers: ['b'] },
  ]));
  assert.deepEqual(memberMap(result), { b: { groupId: 'first' }, c: { groupId: 'second' } });
  assert.deepEqual(state(result).groups.map(group => [group.id, group.order]), [['first', 0], ['second', 1]]);
});

test('member references require a real prompt present in current order', () => {
  const source = fixture([{ id: 'g', memberIdentifiers: ['a', 'b', 'ghost'] }]);
  source.prompt_order[0].order = ['a', 'ghost'];
  assert.deepEqual(memberMap(withImportedPromptGroups(source)), { a: { groupId: 'g' } });
});

test('missing and duplicate group IDs are deterministic and do not collide with explicit later IDs', () => {
  const source = fixture([
    { name: '缺ID', memberIdentifiers: ['a'] },
    { id: 'entry-group-1', memberIdentifiers: ['b'] },
    { id: 'same', memberIdentifiers: ['c'] },
    { id: 'same', memberIdentifiers: ['d'] },
  ]);
  const result = withImportedPromptGroups(source);
  assert.deepEqual(state(result), state(withImportedPromptGroups(structuredClone(source))));
  assert.deepEqual(state(result).groups.map(group => group.id), ['entry-group-1-2', 'entry-group-1', 'same', 'entry-group-4']);
});

test('special object keys are real own membership records and never change prototypes', () => {
  const source = fixture([{ id: '__proto__', memberIdentifiers: ['__proto__', 'constructor', 'toString'] }], ['__proto__', 'constructor', 'toString']);
  const result = withImportedPromptGroups(source);
  const metadata = memberMap(result);
  assert.equal(Object.getPrototypeOf(metadata), Object.prototype);
  for (const id of ['__proto__', 'constructor', 'toString']) {
    assert.equal(Object.hasOwn(metadata, id), true);
    assert.deepEqual(metadata[id], { groupId: '__proto__' });
  }
  assert.equal(Object.prototype.groupId, undefined);
});

test('invalid optional data returns original and does not add prompt_order or extensions', () => {
  const missingOrder = fixture([{ id: 'g', memberIdentifiers: ['a'] }]);
  delete missingOrder.prompt_order;
  const values = [null, undefined, 7, [], {}, { prompts: [] }, missingOrder,
    fixture(null), fixture({}), fixture([null, 3, [], {}]), fixture([{ startIdentifier: 'missing', endIdentifier: 'a' }])];
  for (const value of values) {
    const before = structuredClone(value);
    assert.equal(withImportedPromptGroups(value), value);
    assert.deepEqual(value, before);
  }
});

test('converts without a previous toolkit and retains unrelated legacy extension data', () => {
  const source = fixture([{ id: 12, name: 42, memberIdentifiers: ['a'] }]);
  delete source.extensions.baibaiToolkit;
  const result = withImportedPromptGroups(source);
  assert.deepEqual(state(result).groups, [{ id: '12', name: '42', order: 0, collapsed: true, enabled: true }]);
  assert.equal(result.extensions.extra, source.extensions.extra);
  assert.equal(source.extensions.baibaiToolkit, undefined);
});
