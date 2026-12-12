/** Verify credentials with your hosted identity provider and return the project operator's stable ID. */
export type TrustedOperatorResolver = (request: Request) => Promise<{ readonly id: string } | null>;

/** Configure a trusted provider before enabling document API access on a hosted runtime. */
export const trustedOperator: TrustedOperatorResolver | undefined = undefined;
