import { FlowEngine, FlowEngineProvider } from '@nocobase/flow-engine';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from 'antd';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RulesPage from '../pages/RulesPage';
import type { RuleRecord } from '../rules/types';

const rule: RuleRecord = {
  id: '1',
  title: 'Teachers edit',
  message: null,
  enabled: true,
  dataSourceKey: 'main',
  collectionName: 'students',
  effect: 'allow',
  actions: ['get', 'update'],
  // Not supported by the visual editor.
  condition: { $not: { code: 'x' } },
  fields: ['code'],
  maxPageSize: null,
  allowNewFields: false,
  roles: [{ name: 'teacher', title: 'Teacher' }],
};

const rules = { list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), destroy: vi.fn() };
const roles = { list: vi.fn(), update: vi.fn(), duplicate: vi.fn() };
const inheritance = { list: vi.fn(), create: vi.fn(), update: vi.fn() };
const effective = { get: vi.fn(), check: vi.fn() };
const resources = { betterAclEffective: effective, roles, betterAclRules: rules, betterAclInheritance: inheritance };

function renderPage() {
  const engine = new FlowEngine();
  engine.context.defineProperty('api', {
    value: { resource: (name: keyof typeof resources) => resources[name] },
  });
  engine.context.defineProperty('i18n', {
    value: {
      t: (key: string, values: Record<string, unknown> = {}) =>
        key.replace(/\{\{(\w+)\}\}/g, (match, name) => String(values[name] ?? match)),
    },
  });
  // Without an interface, the condition builder has no operators for a field.
  const interfaces = {
    input: { filterable: { operators: [{ value: '$eq', label: 'is' }] } },
    o2m: { filterable: { nested: true } },
  };
  engine.context.dataSourceManager.setCollectionFieldInterfaceManager({
    getFieldInterface: (name: keyof typeof interfaces) => interfaces[name],
  });
  engine.context.dataSourceManager.getDataSource('main').addCollection({
    name: 'students',
    title: 'Students',
    fields: [
      { name: 'code', type: 'string', interface: 'input', uiSchema: { title: 'Code' } },
      { name: 'classId', type: 'bigInt', isForeignKey: true },
      { name: 'notes', type: 'hasMany', interface: 'o2m', target: 'notes', uiSchema: { title: 'Notes' } },
    ],
  });
  engine.context.dataSourceManager.getDataSource('main').addCollection({
    name: 'notes',
    fields: [{ name: 'body', type: 'string', interface: 'input', uiSchema: { title: 'Body' } }],
  });
  engine.context.dataSourceManager.getDataSource('main').addCollection({
    name: 'users',
    fields: [{ name: 'nickname', type: 'string', interface: 'input' }],
  });
  engine.context.defineProperty('$env', {
    value: {},
    meta: {
      type: 'object',
      title: 'Variables and secrets',
      properties: async () => ({ CAMPUS: { type: 'string', title: 'CAMPUS' } }),
    },
  });
  return render(
    <FlowEngineProvider engine={engine}>
      <App>
        <RulesPage />
      </App>
    </FlowEngineProvider>,
  );
}

const choose = async (label: string, option: string) => {
  fireEvent.mouseDown(screen.getByLabelText(label));
  fireEvent.click(await screen.findByText(option, { selector: '.ant-select-item-option-content' }));
};

const next = async (step: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => expect(document.querySelector('.ant-steps-item-active').textContent).toContain(step));
};
const setTitle = (value: string) => fireEvent.change(screen.getByLabelText('Title'), { target: { value } });

describe('RulesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rules.list.mockResolvedValue({ data: { data: [rule], meta: { count: 1 } } });
    effective.check.mockResolvedValue({ data: { data: [] } });
    inheritance.list.mockResolvedValue({ data: { data: [] } });
    roles.list.mockResolvedValue({
      data: {
        data: [
          { name: 'root', title: 'Root' },
          { name: 'teacher', title: 'Teacher' },
        ],
      },
    });
    for (const action of [rules.create, rules.update, rules.destroy, inheritance.create, inheritance.update]) {
      action.mockResolvedValue({});
    }
  });

  it('lists the rules', async () => {
    renderPage();
    const row = (await screen.findByText('Teachers edit')).closest('tr');
    expect(within(row).getByText('Students')).toBeTruthy();
    expect(within(row).getByText('With condition')).toBeTruthy();
    expect(within(row).getByText('Teacher')).toBeTruthy();
  });

  it('disables a rule', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('switch', { name: 'Enabled: Teachers edit' }));
    await waitFor(() => expect(rules.update).toHaveBeenCalledWith({ filterByTk: '1', values: { enabled: false } }));
  });

  it('deletes a rule only after confirmation', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete: Teachers edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(rules.destroy).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(rules.destroy).toHaveBeenCalledWith({ filterByTk: '1' }));
  });

  it('adds a rule, without root as a role and without foreign keys in "select all"', async () => {
    renderPage();
    await screen.findByText('Teachers edit');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    await screen.findByLabelText('Title');
    expect(screen.queryByLabelText('Replace inherited permissions for these actions')).toBeNull();
    await choose('Collection', 'Students (students)');
    fireEvent.mouseDown(screen.getByLabelText('Roles'));
    await screen.findByText('Teacher', { selector: '.ant-select-item-option-content' });
    expect(screen.queryByText('Root', { selector: '.ant-select-item-option-content' })).toBeNull();
    fireEvent.click(screen.getByText('Teacher', { selector: '.ant-select-item-option-content' }));
    expect(screen.queryByText(/this is a rule of the collection/)).toBeNull();
    fireEvent.click(screen.getByLabelText('Replace inherited permissions for these actions'));
    await next('Fields and records');
    fireEvent.click(screen.getByRole('button', { name: 'Select all except foreign keys' }));
    await next('Title and status');
    setTitle('New');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(rules.create).toHaveBeenCalledWith({
        values: {
          title: 'New',
          message: null,
          enabled: true,
          dataSourceKey: 'main',
          collectionName: 'students',
          effect: 'allow',
          actions: ['get', 'list'],
          condition: null,
          fields: ['code', 'notes'],
          maxPageSize: null,
          allowNewFields: false,
          isDefault: false,
          overridesInherited: true,
          roles: ['teacher'],
        },
      }),
    );
  }, 30000);

  it('does not save an unfinished condition', async () => {
    renderPage();
    await screen.findByText('Teachers edit');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    await screen.findByLabelText('Title');
    await choose('Collection', 'Students (students)');
    await next('Fields and records');
    fireEvent.click(screen.getByRole('button', { name: 'Select all except foreign keys' }));
    fireEvent.click(await screen.findByRole('button', { name: /Add condition$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Complete or remove every condition');
    expect(document.querySelector('.ant-steps-item-active').textContent).toContain('Fields and records');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  }, 30000);

  it('makes a rule without roles a rule of the collection, and a deny rule without fields cover the record', async () => {
    renderPage();
    await screen.findByText('Teachers edit');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    fireEvent.click(await screen.findByLabelText('Deny'));
    expect(screen.getByText(/this is a rule of the collection/)).toBeTruthy();
    // The collection is still missing.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('This field is required');
    await choose('Collection', 'Students (students)');
    await next('Fields and records');
    await next('Title and status');
    setTitle('Closed');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rules.create).toHaveBeenCalled());
    expect(rules.create.mock.calls[0][0].values).toMatchObject({
      effect: 'deny',
      fields: null,
      isDefault: true,
      overridesInherited: false,
      roles: [],
    });
  }, 30000);

  it('shows the step with the mistake when saving from another step', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Teachers edit' }));
    await screen.findByLabelText('Title');
    setTitle(' ');
    expect(screen.queryByRole('textbox', { name: 'Title' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('textbox', { name: 'Title' })).toBeTruthy();
    expect(rules.update).not.toHaveBeenCalled();
  }, 30000);

  it('asks for an error message only on deny rules', async () => {
    renderPage();
    await screen.findByText('Teachers edit');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    await screen.findByLabelText('Title');
    expect(screen.queryByLabelText('Error message')).toBeNull();
    fireEvent.click(screen.getByLabelText('Deny'));
    expect(await screen.findByLabelText('Error message')).toBeTruthy();
  }, 30000);

  it('offers the record and the variables of the server in one picker, and keeps them when saving', async () => {
    const condition = {
      $and: [{ '{{$nRole}}': { $eq: 'teacher' } }, { '{{$env.CAMPUS}}': { $includes: 'North' } }],
    };
    rules.list.mockResolvedValue({ data: { data: [{ ...rule, condition }], meta: { count: 1 } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Teachers edit' }));
    // The pickers show the titles of the saved variables, not their paths.
    expect(await screen.findByDisplayValue('Current role')).toBeTruthy();
    expect(await screen.findByDisplayValue(/Variables and secrets.*CAMPUS/)).toBeTruthy();
    await next('Fields and records');
    fireEvent.click(screen.getByText('Add condition'));
    await waitFor(() => expect(screen.getAllByPlaceholderText('Select field')).toHaveLength(3));
    fireEvent.focus(screen.getAllByPlaceholderText('Select field')[2]);
    const options = () => [...document.querySelectorAll('.ant-cascader-menu-item')].map((item) => item.textContent);
    await waitFor(() =>
      expect(options()).toEqual(['Current record', 'Current user', 'Current role', 'Variables and secrets']),
    );
    const closeButtons = screen.getAllByLabelText('icon-close');
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rules.update).toHaveBeenCalled());
    expect(rules.update.mock.calls[0][0].values.condition).toEqual(condition);
  }, 30000);

  it('offers "every" only for conditions on several related records', async () => {
    const condition = { $and: [{ code: { $eq: 'a' } }, { notes: { body: { $eq: 'b' } } }] };
    rules.list.mockResolvedValue({ data: { data: [{ ...rule, condition }], meta: { count: 1 } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Teachers edit' }));
    await screen.findByLabelText('Title');
    await next('Fields and records');
    // Fails when there is one for each row.
    fireEvent.mouseDown(
      await screen.findByRole('combobox', { name: 'Related records that must match' }, { timeout: 5000 }),
    );
    fireEvent.click(await screen.findByText('All', { selector: '.ant-select-item-option-content' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rules.update).toHaveBeenCalled());
    expect(rules.update.mock.calls[0][0].values.condition).toEqual({
      $and: [{ code: { $eq: 'a' } }, { notes: { body: { $eq: 'b', $every: true } } }],
    });
  }, 30000);

  it('suggests existing rules for the same collection and action, and adds the roles to a reused one', async () => {
    const other = { ...rule, id: '2', title: 'Teachers delete', actions: ['destroy'] };
    const shared = { ...rule, id: '3', title: 'Everyone reads', isDefault: true, roles: [] };
    roles.list.mockResolvedValue({ data: { data: ['teacher', 'assistant'].map((name) => ({ name, title: name })) } });
    rules.list.mockResolvedValue({ data: { data: [rule, other, shared], meta: { count: 3 } } });
    renderPage();
    await screen.findByText('Teachers edit');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    await screen.findByLabelText('Title');
    await choose('Roles', 'assistant');
    expect(screen.queryByText('Reuse an existing rule?')).toBeNull();
    await choose('Collection', 'Students (students)');
    const reuse = await screen.findByRole('button', { name: 'Reuse: Teachers edit' });
    // The preselected actions are "get" and "list".
    expect(screen.queryByRole('button', { name: 'Reuse: Teachers delete' })).toBeNull();
    // Adding roles would take the rule away from everyone else.
    expect(screen.queryByRole('button', { name: 'Reuse: Everyone reads' })).toBeNull();
    fireEvent.click(reuse);
    await screen.findByText(/You are reusing an existing rule/);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rules.update).toHaveBeenCalled());
    expect(rules.create).not.toHaveBeenCalled();
    expect(rules.update.mock.calls[0][0]).toMatchObject({
      filterByTk: '1',
      values: { title: 'Teachers edit', actions: ['get', 'update'], roles: ['teacher', 'assistant'] },
    });
  }, 30000);

  it('shows the effective permissions of a role', async () => {
    const action = { action: 'get', allowed: true, fields: ['code'], conditional: true, denies: [] };
    effective.get.mockResolvedValue({
      data: {
        data: {
          role: 'teacher',
          inherited: ['junior'],
          snippets: ['pm.x'],
          collections: [
            {
              dataSourceKey: 'main',
              name: 'students',
              actions: [{ ...action, sources: [{ role: 'junior', rule: 'Juniors read', isDefault: false }] }],
            },
          ],
        },
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Effective permissions' }));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.queryByRole('combobox')).toBeNull();
    fireEvent.click(await drawer.findByText('Teacher', { selector: '.ant-tree-title' }));
    expect(await drawer.findByText('pm.x')).toBeTruthy();
    expect(effective.get).toHaveBeenCalledWith({ filterByTk: 'teacher' });
    fireEvent.mouseEnter(drawer.getByText('View one record'));
    expect((await screen.findByRole('tooltip')).textContent).toContain('junior: Juniors read');
  }, 30000);

  it('edits the description of a role', async () => {
    const saved = { name: 'teacher', title: 'Teacher', description: null as string | null };
    roles.list.mockImplementation(async () => ({ data: { data: [{ ...saved }] } }));
    roles.update.mockImplementation(async ({ values }) => Object.assign(saved, values));
    effective.get.mockResolvedValue({
      data: { data: { role: 'teacher', inherited: [], snippets: ['pm.x'], collections: [] } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Effective permissions' }));
    const drawer = within(await screen.findByRole('dialog'));
    fireEvent.click(await drawer.findByText('Teacher', { selector: '.ant-tree-title' }));
    const edit = async (value: string) => {
      fireEvent.click(await drawer.findByRole('button', { name: 'Edit description' }));
      const input = document.querySelector('.ant-typography-edit-content textarea') as HTMLTextAreaElement;
      const before = input.value;
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      return before;
    };
    expect(await edit(' Grades students ')).toBe('');
    expect(await drawer.findByText('Grades students')).toBeTruthy();
    expect(await edit('')).toBe('Grades students');
    await waitFor(() =>
      expect(roles.update.mock.calls.map(([{ values }]) => values.description)).toEqual(['Grades students', null]),
    );
    expect(roles.update).toHaveBeenLastCalledWith({ filterByTk: 'teacher', values: { description: null } });
  }, 30000);

  it('duplicates a role and shows the copy', async () => {
    const names = ['teacher'];
    roles.list.mockImplementation(async () => ({ data: { data: names.map((name) => ({ name, title: name })) } }));
    roles.duplicate.mockRejectedValueOnce(new Error('taken')).mockImplementation(async () => {
      names.push('r_new');
      return { data: { data: { name: 'r_new' } } };
    });
    effective.get.mockImplementation(async ({ filterByTk }) => ({
      data: { data: { role: filterByTk, inherited: [], snippets: [], collections: [] } },
    }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Effective permissions' }));
    const drawer = within(await screen.findByRole('dialog'));
    fireEvent.click(await drawer.findByText('teacher', { selector: '.ant-tree-title' }));
    fireEvent.click(await drawer.findByRole('button', { name: 'Duplicate role' }));
    const input = (await screen.findByLabelText('Name of the new role')) as HTMLInputElement;
    expect(input.value).toBe('teacher (copy)');
    fireEvent.change(input, { target: { value: 'Assistant' } });
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    await waitFor(() => expect(roles.duplicate).toHaveBeenCalledTimes(1));
    // The form is still there after a failure.
    await waitFor(() => expect(document.querySelector('.ant-btn-loading')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    await waitFor(() => expect(document.querySelector('.ant-tree-node-selected')?.textContent).toBe('r_new'));
    expect(roles.duplicate).toHaveBeenLastCalledWith({ filterByTk: 'teacher', values: { title: 'Assistant' } });
  }, 30000);

  it('shows the inheritance as a tree and edits it, without offering a circle', async () => {
    const saved = [
      { roleName: 'senior', parents: ['junior'] },
      { roleName: 'junior', parents: ['base'] },
    ];
    roles.list.mockResolvedValue({
      data: { data: ['root', 'base', 'junior', 'senior', 'head'].map((name) => ({ name, title: name })) },
    });
    inheritance.list.mockImplementation(async () => ({ data: { data: saved.map((row) => ({ ...row })) } }));
    inheritance.create.mockImplementation(async ({ values }) => saved.push(values));
    effective.get.mockImplementation(async ({ filterByTk }) => ({
      data: { data: { role: filterByTk, inherited: [], snippets: [], collections: [] } },
    }));
    renderPage();
    expect(screen.queryByRole('button', { name: 'Role inheritance' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Effective permissions' }));
    const drawer = within(await screen.findByRole('dialog'));
    const nodes = () =>
      [...document.querySelectorAll('.ant-tree-list-holder .ant-tree-treenode')].map((node) => [
        node.textContent,
        node.querySelectorAll('.ant-tree-indent-unit').length,
      ]);
    await waitFor(() =>
      expect(nodes()).toEqual([
        ['base', 0],
        ['junior', 1],
        ['senior', 2],
        ['head', 0],
      ]),
    );
    fireEvent.click(drawer.getByText('base', { selector: '.ant-tree-title' }));
    expect(await drawer.findByText('junior, senior')).toBeTruthy();
    expect(nodes()).toHaveLength(4);
    expect(document.querySelector('.ant-tree-node-selected')?.textContent).toBe('base');

    const option = (role: string) =>
      [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')]
        .filter((item) => item.textContent === role)
        .pop();
    fireEvent.mouseDown(drawer.getByRole('combobox', { name: 'Inherits from' }));
    await waitFor(() => expect(option('head')).toBeTruthy());
    expect(option('root')).toBeUndefined();
    expect(option('senior').className).toContain('ant-select-item-option-disabled');
    expect(effective.check).toHaveBeenCalledTimes(1);
    fireEvent.click(option('head'));
    await waitFor(() =>
      expect(inheritance.create).toHaveBeenCalledWith({ values: { roleName: 'base', parents: ['head'] } }),
    );
    await waitFor(() =>
      expect(nodes()).toEqual([
        ['head', 0],
        ['base', 1],
        ['junior', 2],
        ['senior', 3],
      ]),
    );
    expect(effective.check).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByLabelText('close', { selector: '.ant-select-selection-item-remove *' }));
    await waitFor(() =>
      expect(inheritance.update).toHaveBeenCalledWith({ filterByTk: 'base', values: { parents: [] } }),
    );
  }, 30000);

  it('warns about possible problems and opens the rule', async () => {
    const issue = {
      type: 'shadowedFields',
      severity: 'warning',
      dataSourceKey: 'main',
      collectionName: 'students',
      rules: [
        { id: '1', title: 'Teachers edit' },
        { id: '9', title: 'R&D' },
      ],
      roles: ['teacher'],
      actions: ['get'],
      fields: ['code'],
      detail: '',
    };
    effective.check.mockResolvedValue({ data: { data: [issue] } });
    rules.get.mockResolvedValue({ data: { data: rule } });
    renderPage();
    expect(await screen.findByText('Warning: 1')).toBeTruthy();
    expect(
      await screen.findByText('The rule allows fields that "R&D" always denies (View one record): Code.'),
    ).toBeTruthy();
    const panel = within(document.querySelector<HTMLElement>('.ant-collapse'));
    await panel.findByText('Roles: Teacher');
    fireEvent.click(panel.getByRole('button', { name: 'Edit: Teachers edit' }));
    expect(await screen.findByText('Edit rule')).toBeTruthy();
    expect(rules.get).toHaveBeenCalledWith({ filterByTk: '1', appends: ['roles'] });
  }, 30000);

  it('checks again after a change, and says when the check failed', async () => {
    renderPage();
    const toggle = await screen.findByRole('switch', { name: 'Enabled: Teachers edit' });
    expect(document.querySelector('.ant-collapse')).toBeNull();
    effective.check.mockRejectedValue(new Error('no'));
    fireEvent.click(toggle);
    expect(await screen.findByText('The rules could not be checked')).toBeTruthy();
  }, 30000);

  it('keeps a condition that the visual editor cannot show', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Teachers edit' }));
    await screen.findByLabelText('Title');
    await next('Fields and records');
    const editor = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Condition' });
    expect(editor.value).toBe(JSON.stringify(rule.condition, null, 2));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rules.update).toHaveBeenCalled());
    expect(rules.update.mock.calls[0][0]).toMatchObject({
      filterByTk: '1',
      values: { condition: rule.condition, fields: ['code'], roles: ['teacher'] },
    });
  }, 30000);
});
