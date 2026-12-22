
export function HubFailure(status: number, code: string, message: string) {
  return Object.assign(new Error(message), { status, code });
}

export function failure(error: unknown) {
  return error instanceof Error ? error as Error & { status?: number; code?: string } : new Error(String(error)) as Error & { status?: number; code?: string };
}
