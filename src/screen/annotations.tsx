import type { ReactNode } from 'react';

export interface AIActionProps {
  name?: string;
  description?: string;
  children?: ReactNode;
}

export function AIAction({ children }: AIActionProps) {
  return <>{children}</>;
}

export interface AIScreenActionProps {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  onRun: (args: Record<string, unknown>) => unknown;
  disabled?: boolean;
}

export function AIScreenAction(_props: AIScreenActionProps) {
  return null;
}

export interface AIBusyProps {
  when: boolean;
  label?: string;
  children?: ReactNode;
}

export function AIBusy({ children }: AIBusyProps) {
  return <>{children}</>;
}

export function AIIgnore({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}
