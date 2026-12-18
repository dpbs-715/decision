export interface Failure<Code extends string = string> {
  status: 'failed';
  error: { code: Code; message: string; retryable: boolean };
}

export function failure<Code extends string>(code: Code, message: string): Failure<Code> {
  return { status: 'failed', error: { code, message, retryable: false } };
}
