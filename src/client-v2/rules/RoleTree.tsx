import { Tree, type TreeDataNode } from 'antd';
import React, { useMemo } from 'react';
import { useT } from '../locale';
import type { RoleInheritance, RoleOption } from './types';

type RoleNode = TreeDataNode & { roleName: string; children: RoleNode[] };

interface RoleTreeProps {
  roles: RoleOption[];
  rows: RoleInheritance[];
  title: (roleName: string) => string;
  selected?: string;
  onSelect: (roleName: string) => void;
}

/** Shows all roles, with the roles that inherit from a role below it. */
export function RoleTree({ roles, rows, title, selected, onSelect }: RoleTreeProps) {
  const t = useT();
  const { nodes, keys } = useMemo(() => {
    const names = roles.map(({ name }) => name);
    const parentsOf = (name: string) =>
      (rows.find((row) => row.roleName === name)?.parents ?? []).filter((parent) => names.includes(parent));
    // A role with several parents appears below each of them, so its key is the way to it.
    const keysByRole = new Map<string, string[]>();
    const toNode = (name: string, path: string[]): RoleNode => {
      const way = [...path, name];
      const key = JSON.stringify(way);
      keysByRole.set(name, [...(keysByRole.get(name) ?? []), key]);
      return {
        key,
        roleName: name,
        title: title(name),
        children: names
          .filter((heir) => !way.includes(heir) && parentsOf(heir).includes(name))
          .map((heir) => toNode(heir, way)),
      };
    };
    const tree = names.filter((name) => !parentsOf(name).length).map((name) => toNode(name, []));
    // Roles in a damaged inheritance circle have no top, but must stay reachable to repair it.
    names.forEach((name) => {
      if (!keysByRole.has(name)) {
        tree.push(toNode(name, []));
      }
    });
    return { nodes: tree, keys: keysByRole };
  }, [roles, rows, title]);

  return (
    <Tree<RoleNode>
      // Opens the new nodes as well when the inheritance changes.
      key={JSON.stringify(nodes)}
      showLine
      blockNode
      defaultExpandAll
      // Highlights a role everywhere it appears. Only one role can be selected.
      multiple
      selectedKeys={(selected && keys.get(selected)) || []}
      aria-label={t('Roles')}
      treeData={nodes}
      onSelect={(_, { node }) => onSelect(node.roleName)}
    />
  );
}
