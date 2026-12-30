export type ConditionFilter = Record<string, unknown>;

export interface ConditionItem {
  /** Starts with what is tested: `record.code`, `user.faculty.id`, `role` or `$env.NAME`. */
  path: string;
  operator: string;
  value: unknown;
  /** All related records must match, instead of any of them. */
  every?: boolean;
}

export interface ConditionGroup {
  logic: '$and' | '$or';
  items: (ConditionItem | ConditionGroup)[];
}

/** The same variables as in built-in data scopes, for example `{{$user.id}}`. */
export function variableToPath(value: unknown): string | undefined {
  const name = typeof value === 'string' ? value.match(/^\{\{\s*([^{}\s]+)\s*\}\}$/)?.[1] : undefined;
  if (name === '$nRole') {
    return 'role';
  }
  return name?.startsWith('$user.') ? name.slice(1) : name?.startsWith('$env.') ? name : undefined;
}

export function pathToVariable(path: string): string | undefined {
  if (path === 'role') {
    return '{{$nRole}}';
  }
  return /^user\../.test(path) ? `{{$${path}}}` : /^\$env\../.test(path) ? `{{${path}}}` : undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isGroup = (item: ConditionItem | ConditionGroup): item is ConditionGroup => 'items' in item;

/** Returns null when a part of the filter has no equivalent in the condition editor. */
function parseItems(filter: unknown, path: string[] = []): ConditionGroup['items'] | null {
  if (!isObject(filter)) {
    return path.length && !Array.isArray(filter) ? [{ path: path.join('.'), operator: '$eq', value: filter }] : null;
  }
  const items: ConditionGroup['items'] = [];
  const { $every: every = false, ...tests } = filter;
  // Next to `$every` there are only operators.
  if (typeof every !== 'boolean' || (every && Object.keys(tests).some((key) => !key.startsWith('$')))) {
    return null;
  }
  for (const [key, value] of Object.entries(tests)) {
    if (key === '$and' || key === '$or') {
      const group = path.length ? null : parseGroup(key, value);
      if (!group) {
        return null;
      }
      items.push(group);
    } else if (key.startsWith('$')) {
      if (!path.length) {
        return null;
      }
      items.push({ path: path.join('.'), operator: key, value, ...(every && { every }) });
    } else if (key.includes('{{')) {
      const variable = path.length ? undefined : variableToPath(key);
      const conditions = variable ? parseItems(value, [variable]) : null;
      // The variable is written out in full, so there is nothing to nest below it.
      if (!conditions?.every((item) => 'path' in item && item.path === variable)) {
        return null;
      }
      items.push(...conditions);
    } else {
      const nested = parseItems(value, [...(path.length ? path : ['record']), ...key.split('.')]);
      if (!nested) {
        return null;
      }
      items.push(...nested);
    }
  }
  return items.length ? items : null;
}

function parseGroup(logic: ConditionGroup['logic'], value: unknown): ConditionGroup | null {
  if (!Array.isArray(value) || !value.length) {
    return null;
  }
  const items: ConditionGroup['items'] = [];
  for (const entry of value) {
    const parsed = parseItems(entry);
    if (!parsed) {
      return null;
    }
    // Conditions within one entry are joined by "and", also inside an "or" group.
    if (logic === '$or' && parsed.length > 1) {
      items.push({ logic: '$and', items: parsed });
    } else {
      items.push(...parsed);
    }
  }
  return { logic, items };
}

/**
 * Converts a saved filter for the condition editor. Returns null when the editor cannot show all of it, or when it does
 * not offer one of the operators, because the editor would then drop or replace that condition without a warning.
 */
export function filterToGroup(
  filter: ConditionFilter | null | undefined,
  supports: (item: ConditionItem) => boolean,
): ConditionGroup | null {
  if (!filter || !Object.keys(filter).length) {
    return { logic: '$and', items: [] };
  }
  const items = parseItems(filter);
  const supported = (item: ConditionItem | ConditionGroup): boolean =>
    isGroup(item) ? item.items.every(supported) : supports(item);
  if (!items?.every(supported)) {
    return null;
  }
  return items.length === 1 && isGroup(items[0]) ? items[0] : { logic: '$and', items };
}

function isBlank(value: unknown) {
  // Null is a deliberate choice in the editor.
  return (
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && !value.length) ||
    (isObject(value) && !Object.keys(value).length)
  );
}

/**
 * Converts the editor state to a filter, or null when there are no conditions. Throws on an unfinished condition:
 * leaving it out would silently widen the rule to more records.
 */
export function groupToFilter(group: ConditionGroup): ConditionFilter | null {
  if (!group.items.length) {
    return null;
  }
  return {
    [group.logic]: group.items.map((item) => {
      if (isGroup(item)) {
        const nested = groupToFilter(item);
        if (!nested) {
          throw new Error('Incomplete condition');
        }
        return nested;
      }
      if (!item.path || !item.operator || isBlank(item.value)) {
        throw new Error('Incomplete condition');
      }
      const variable = pathToVariable(item.path);
      const tests = { [item.operator]: item.value, ...(item.every && { $every: true }) };
      if (variable) {
        return { [variable]: tests };
      }
      const [root, ...fields] = item.path.split('.');
      if (root !== 'record' || !fields.length) {
        throw new Error('Incomplete condition');
      }
      return fields.reduceRight<unknown>((leaf, key) => ({ [key]: leaf }), tests) as ConditionFilter;
    }),
  };
}

export function parseJsonCondition(text: string): ConditionFilter | null {
  if (!text.trim()) {
    return null;
  }
  const value: unknown = JSON.parse(text);
  if (value === null) {
    return null;
  }
  if (!isObject(value)) {
    throw new Error('Not a filter object');
  }
  return Object.keys(value).length ? value : null;
}
