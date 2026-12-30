import { describe, expect, it } from 'vitest';
import { type ConditionItem, filterToGroup, groupToFilter, parseJsonCondition } from '../rules/condition';

const any = () => true;

describe('rule conditions', () => {
  it('keeps the meaning of a filter that is opened and saved', () => {
    const filter = {
      teacherId: '{{$user.id}}',
      $or: [{ class: { name: { $eq: 'A' } } }, { score: { $gt: 1, $lt: 5 }, code: { $eq: null } }],
    };
    expect(groupToFilter(filterToGroup(filter, any))).toEqual({
      $and: [
        { teacherId: { $eq: '{{$user.id}}' } },
        {
          $or: [
            { class: { name: { $eq: 'A' } } },
            { $and: [{ score: { $gt: 1 } }, { score: { $lt: 5 } }, { code: { $eq: null } }] },
          ],
        },
      ],
    });
  });

  it('returns what it saved', () => {
    const filter = { $or: [{ class: { name: { $eq: 'A' } } }, { $and: [{ code: { $includes: 'x' } }] }] };
    expect(groupToFilter(filterToGroup(filter, any))).toEqual(filter);
  });

  it('keeps conditions on variables', () => {
    const filter = {
      $or: [
        { '{{$user.faculty.id}}': { $eq: 1 } },
        { '{{$nRole}}': { $in: ['a'] } },
        { '{{$env.CAMPUS}}': { $ne: '{{$user.campus}}' } },
        { user: { id: { $eq: 1 } } },
      ],
    };
    const group = filterToGroup(filter, any);
    expect(group.items.map((item) => 'path' in item && item.path)).toEqual([
      'user.faculty.id',
      'role',
      '$env.CAMPUS',
      'record.user.id',
    ]);
    expect(groupToFilter(group)).toEqual(filter);
  });

  it('keeps "every"', () => {
    const filter = {
      $and: [
        { roles: { higherThanAdmin: { $isFalsy: true, $every: true } } },
        { '{{$user.roles.name}}': { $ne: 'x', $every: true } },
        { roles: { name: { $eq: 'a' } } },
      ],
    };
    expect(groupToFilter(filterToGroup(filter, any))).toEqual(filter);
  });

  it('uses no filter for no conditions', () => {
    expect(groupToFilter(filterToGroup(null, any))).toBeNull();
    expect(groupToFilter(filterToGroup({}, any))).toBeNull();
  });

  it.each([
    [{ $not: { code: 'x' } }],
    [{ code: ['a', 'b'] }],
    [{ class: { $or: [{ name: 'A' }] } }],
    [{ $and: [] }],
    [{ $every: true }],
    [{ roles: { name: { $every: true } } }],
    [{ roles: { name: { $eq: 'a', $every: 1 } } }],
    [{ roles: { name: 'a', $every: true } }],
    [{ '{{$user.faculty}}': { id: 1 } }],
    [{ '{{$date.now}}': 'x' }],
    [{ class: { '{{$user.id}}': 1 } }],
    [{ $and: [{ code: { $eq: 'a' } }, {}] }],
  ])('does not open %j in the visual editor', (filter) => {
    expect(filterToGroup(filter, any)).toBeNull();
  });

  it('does not open a nested operator that the editor would replace', () => {
    const supports = ({ operator }: ConditionItem) => operator !== '$custom';
    expect(filterToGroup({ $or: [{ code: 'a' }, { code: { $custom: 1 } }] }, supports)).toBeNull();
  });

  it.each([
    [{ path: '', operator: '$eq', value: 'a' }],
    [{ path: 'record', operator: '$eq', value: 'a' }],
    [{ path: 'user', operator: '$eq', value: 'a' }],
    [{ path: 'record.code', operator: '', value: 'a' }],
    [{ path: 'record.code', operator: '$eq', value: '' }],
    [{ path: 'record.code', operator: '$in', value: [] }],
    [{ path: 'record.date', operator: '$dateOn', value: undefined }],
    [{ logic: '$or' as const, items: [] }],
  ])('rejects the unfinished condition %j instead of dropping it', (item) => {
    const done = { path: 'record.code', operator: '$eq', value: 0 };
    expect(() => groupToFilter({ logic: '$and', items: [done, item] })).toThrow();
  });

  it('reads JSON conditions', () => {
    expect(parseJsonCondition(' ')).toBeNull();
    expect(parseJsonCondition('{}')).toBeNull();
    expect(parseJsonCondition('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseJsonCondition('[1]')).toThrow();
    expect(() => parseJsonCondition('{')).toThrow();
  });
});
