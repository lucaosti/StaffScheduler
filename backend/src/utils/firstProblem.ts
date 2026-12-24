import { ZodError } from 'zod';

/** The first problem of a refused value in one line, for a report by row. */
export const firstProblem = ({ issues: [issue] }: ZodError): string => `${issue.path.join('.')}: ${issue.message}`;
