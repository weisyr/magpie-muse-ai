// Error classification, ported from muse/errors.go (Kind) and login/login.go (Error).
// Messages are fixed strings: never include upstream bodies, URLs with secrets, or credentials.

export const Kind = {
  Transient: "transient",
  Auth: "auth",
  Quota: "quota",
  Refusal: "refusal",
  BadRequest: "bad_request",
  RateLimit: "rate_limit",
};

export class MuseError extends Error {
  constructor(kind, message, opts = {}) {
    super(message);
    this.name = "MuseError";
    this.kind = kind;
    this.noRetry = Boolean(opts.noRetry);
    this.retryAfterMs = opts.retryAfterMs ?? 0;
    this.stage = opts.stage ?? "";
    this.code = opts.code ?? "";
    this.httpStatus = opts.httpStatus ?? 0;
    if (opts.cause) this.cause = opts.cause;
  }
}

export const errTransient = (msg, opts) => new MuseError(Kind.Transient, msg, opts);
export const errAuth = (msg, opts) => new MuseError(Kind.Auth, msg, opts);
export const errQuota = (msg, opts) => new MuseError(Kind.Quota, msg, opts);
export const errRefusal = (msg, opts) => new MuseError(Kind.Refusal, msg, opts);
export const errBadRequest = (msg, opts) => new MuseError(Kind.BadRequest, msg, opts);
export const errRateLimit = (msg, opts) => new MuseError(Kind.RateLimit, msg, opts);

export function kindOf(err) {
  return err instanceof MuseError ? err.kind : Kind.Transient;
}

// Go: Retryable(err) is false only for NoRetry-wrapped errors.
export function retryable(err) {
  return !(err instanceof MuseError && err.noRetry);
}

export function retryAfterMsOf(err) {
  return err instanceof MuseError ? err.retryAfterMs : 0;
}

// Wrap an error as "the request may already have been delivered; do not replay it".
export function noRetry(err) {
  if (err instanceof MuseError) {
    err.noRetry = true;
    return err;
  }
  return new MuseError(Kind.Transient, err?.message || "request failed", { noRetry: true, cause: err });
}
