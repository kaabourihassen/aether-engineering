/** A problem+json answer of the control plane (doc 09). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
    readonly errors?: { path: string; message: string }[],
    /** The problem's own extra members (e.g. a guard refusal's `reasons` and `approvalId`). */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail ?? title);
    this.name = 'ApiError';
  }

  /** What to show a person: the detail when the server gave one, else the title. */
  get display(): string {
    return this.detail ?? this.title;
  }
}

/** The control plane did not answer (network error, or the proxy's 502/503/504). Queries retry it. */
export class Unreachable extends Error {
  constructor(readonly status?: number) {
    super('Control plane unreachable');
    this.name = 'Unreachable';
  }
}

export function toApiError(status: number, body: unknown): ApiError {
  const p = (typeof body === 'object' && body !== null ? body : {}) as Partial<{ code: string; title: string; detail: string; errors: { path: string; message: string }[] }> & Record<string, unknown>;
  const { code, title, detail, errors, type: _type, status: _status, ...extra } = p;
  return new ApiError(status, code ?? `HTTP_${status}`, title ?? `Request failed (${status})`, detail, errors, extra);
}
