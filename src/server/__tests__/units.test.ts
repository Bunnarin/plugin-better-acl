import type { Database } from '@nocobase/database';
import { mockDatabase } from '@nocobase/test';
import betterAclRules from '../collections/better-acl-rules';
import betterAclRulesRoles from '../collections/better-acl-rules-roles';
import { isForeignKeyField } from '../foreign-keys';
import { validateRule } from '../rule-store';
import { testVariable } from '../variable-conditions';
import { prefixFilter } from '../read/filter-guard';
import { toList } from '../read/read-plan';

describe('helpers', () => {
  it('normalises lists from query strings', () => {
    expect(toList('id,student.name')).toEqual(['id', 'student.name']);
    expect(toList({ 0: 'id', 1: 'name' })).toEqual(['id', 'name']);
    expect(toList(['id', '', 3])).toEqual(['id']);
    expect(toList(undefined)).toBeUndefined();
  });

  it('prefixes filters', () => {
    expect(prefixFilter({ $or: [{ name: 'x' }, { age: { $gt: 1 } }] }, 'person')).toEqual({
      $or: [{ 'person.name': 'x' }, { 'person.age': { $gt: 1 } }],
    });
  });

  it('validates rules', () => {
    const valid = { title: 'x', effect: 'allow', collectionName: 'b', actions: ['list'], fields: ['c'] };
    expect(validateRule(valid)).toBeNull();
    expect(validateRule({ ...valid, maxPageSize: null, condition: {} })).toBeNull();
    expect(validateRule({ ...valid, actions: ['destroy'], fields: null })).toBeNull();
    expect(validateRule({ ...valid, effect: 'deny', fields: null })).toBeNull();
    expect(
      validateRule({
        ...valid,
        condition: { $or: [{ '{{$user.dept.id}}': { $eq: 1 } }, { '{{$nRole}}': 'x' }, { '{{$env.A}}': 'x' }] },
      }),
    ).toBeNull();
    for (const invalid of [
      { title: ' ' },
      { effect: 'maybe' },
      { collectionName: undefined },
      { actions: [] },
      { actions: ['view'] },
      { actions: ['associate'] },
      { condition: { $not: { '{{$user.id}}': 1 } } },
      { condition: { class: { '{{$user.id}}': 1 } } },
      { condition: { '{{$date.now}}': 'x' } },
      { fields: null },
      { fields: ['person.name'] },
      { effect: 'deny', fields: [] },
      { condition: [] },
      { maxPageSize: 1.5 },
    ]) {
      expect(validateRule({ ...valid, ...invalid })).toEqual(expect.any(String));
    }
  });

  it('tests roles and settings variables', () => {
    const roles = ['a', 'b'];
    expect(testVariable(roles, { $eq: 'b' })).toBe(true);
    expect(testVariable(roles, { $ne: 'b' })).toBe(false);
    expect(testVariable(roles, { $in: ['c'] })).toBe(false);
    expect(testVariable(roles, { $notIn: ['c'] })).toBe(true);
    expect(testVariable('North campus', { $includes: 'North', $notIncludes: 'South', $notEmpty: true })).toBe(true);
    expect(testVariable('', { $empty: true })).toBe(true);
    expect(testVariable('5', 5)).toBe(true);
    expect(() => testVariable('5', { $gt: 1 })).toThrow();
  });

  it('detects foreign keys without the isForeignKey option', async () => {
    const db: Database = mockDatabase();
    db.collection({ name: 'persons', fields: [{ name: 'name', type: 'string' }] });
    db.collection({
      name: 'students',
      fields: [
        { name: 'code', type: 'string' },
        { name: 'person', type: 'belongsTo', target: 'persons', foreignKey: 'personId' },
        { name: 'notes', type: 'hasMany', target: 'notes', foreignKey: 'studentId' },
      ],
    });
    db.collection({ name: 'notes', fields: [{ name: 'studentId', type: 'bigInt' }] });
    expect(isForeignKeyField(db.getCollection('students'), 'personId')).toBe(true);
    expect(isForeignKeyField(db.getCollection('notes'), 'studentId')).toBe(true);
    expect(isForeignKeyField(db.getCollection('students'), 'code')).toBe(false);
    await db.close();
  });

  it('creates the rule tables before the roles collection is loaded', async () => {
    const db: Database = mockDatabase();
    db.collection(betterAclRulesRoles);
    db.collection(betterAclRules);
    await expect(db.sync()).resolves.not.toThrow();
    await db.close();
  });
});
