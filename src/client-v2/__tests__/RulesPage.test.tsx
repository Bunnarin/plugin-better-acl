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

const rules = { list: vi.fn(), create: vi.fn(), update: vi.fn(), destroy: vi.fn() };
const roles = { list: vi.fn() };

function renderPage() {
  const engine = new FlowEngine();
  engine.context.defineProperty('api', {
    value: { resource: (name: string) => (name === 'roles' ? roles : rules) },
  });
  engine.context.dataSourceManager.getDataSource('main').addCollection({
    name: 'students',
    title: 'Students',
    fields: [
      { name: 'code', type: 'string', interface: 'input', uiSchema: { title: 'Code' } },
      { name: 'classId', type: 'bigInt', isForeignKey: true },
    ],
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

describe('RulesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rules.list.mockResolvedValue({ data: { data: [rule], meta: { count: 1 } } });
    roles.list.mockResolvedValue({
      data: {
        data: [
          { name: 'root', title: 'Root' },
          { name: 'teacher', title: 'Teacher' },
        ],
      },
    });
    for (const action of [rules.create, rules.update, rules.destroy]) {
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
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'New' } });
    await choose('Collection', 'Students (students)');
    fireEvent.click(await screen.findByRole('button', { name: 'Select all except foreign keys' }));
    fireEvent.mouseDown(screen.getByLabelText('Roles'));
    await screen.findByText('Teacher', { selector: '.ant-select-item-option-content' });
    expect(screen.queryByText('Root', { selector: '.ant-select-item-option-content' })).toBeNull();
    fireEvent.click(screen.getByText('Teacher', { selector: '.ant-select-item-option-content' }));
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
          fields: ['code'],
          maxPageSize: null,
          allowNewFields: false,
          roles: ['teacher'],
        },
      }),
    );
  }, 30000);

  it('does not save an unfinished condition', async () => {
    renderPage();
    await screen.findByText('Teachers edit');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'New' } });
    await choose('Collection', 'Students (students)');
    fireEvent.click(await screen.findByRole('button', { name: 'Select all except foreign keys' }));
    fireEvent.click(await screen.findByRole('button', { name: /Add condition$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Complete or remove every condition');
    expect(rules.create).not.toHaveBeenCalled();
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

  it('keeps a condition that the visual editor cannot show', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Teachers edit' }));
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
