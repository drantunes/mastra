export const checkoutFileLimit = 64000;

export type VerificationResult = {
  exitCode?: number | null;
  timedOut?: boolean;
  killed?: boolean;
  stdout?: string;
  stderr?: string;
};

export type SandboxScript =
  | 'check-boundary'
  | 'checkout-file'
  | 'checkout-diff'
  | 'read-oom-kills'
  | 'verification-cpu';
export type SandboxArguments = (name: SandboxScript, ...args: string[]) => string[];
