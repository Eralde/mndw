export interface TypeViolation {
  file: string;
  line: number;
  message: string;
}

export declare const ROLES: readonly string[];
export declare const EXCEPTION_KINDS: readonly string[];
export declare const auditType: (options?: {roots?: string[]; pending?: string[]; base?: string}) => {
  violations: TypeViolation[];
  pendingViolations: number;
  pendingByPrefix: Record<string, number>;
};
