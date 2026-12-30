import { useFlowEngine } from '@nocobase/flow-engine';
import { useCallback } from 'react';

export const NAMESPACE = '@bunnarin/plugin-better-acl';

export type Translate = (key: string, options?: Record<string, unknown>) => string;

export function useT(): Translate {
  const engine = useFlowEngine();
  return useCallback((key, options) => engine.context.t(key, { ns: [NAMESPACE, 'client'], ...options }), [engine]);
}
