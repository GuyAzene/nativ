// What happened inside one request, for its log line.
//
// Each request gets an id and a Trace. Steps record how long they took
// (`otp_ms=310`), facts are added with set() (`cards=6`), and index.ts
// writes it all as the request's one log line. An optional step that fails
// is logged right away as a warning with the request id, and the request
// carries on without it (the response is still useful without, say, the
// parallel lines).

import { errorMessage, log, type Fields } from "./log";

export class Trace {
  readonly fields: Fields = {};
  constructor(readonly id: string) {}

  set(key: string, value: unknown): void {
    this.fields[key] = value;
  }

  // A step the request cannot do without: its failure fails the request.
  async step<T>(name: string, run: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await run();
    } finally {
      this.fields[`${name}_ms`] = Math.round(performance.now() - t0);
    }
  }

  // A step the request can do without: on failure, log it and use `fallback`.
  async optional<T>(name: string, run: () => Promise<T>, fallback: T): Promise<T> {
    const t0 = performance.now();
    try {
      return await run();
    } catch (err) {
      this.skipped(name, err);
      return fallback;
    } finally {
      this.fields[`${name}_ms`] = Math.round(performance.now() - t0);
    }
  }

  // One part of a step failed and was left out (one bundle, one map line);
  // the step goes on with the rest.
  skipped(name: string, err: unknown): void {
    log.warn("step_failed", { req: this.id, step: name, error: errorMessage(err) });
    this.fields[name] = "failed";
  }
}
