import type { Response } from "express";

// The POST body may already be consumed when generation starts. Watch the
// response lifetime so Stop also cancels work after streaming has begun.
export function responseAbortSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller.signal;
}
