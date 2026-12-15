// src/app/core/auth/types.ts

export type AppRole = 'admin' | 'viewer';

export type Action = 'read' | 'create' | 'edit' | 'delete' | 'export' | 'run' | 'download' | 'view' | 'history' | '*';

export interface PermissionRule {
  resource: string;
  action: Action | Action[];
  constraints?: {
    categories?: string[];
    markets?: string[];
    regions?: string[];
    counterparties?: string[];
  };
}

export type UserPermissions = PermissionRule[];

export interface User {
  id: string;
  /** Display label; opaque id when personal data is not stored. */
  name?: string | null;
  /** Optional; portal auth does not persist or return personal email. */
  email?: string | null;
  roles?: AppRole[];
  permissions: UserPermissions;
}
