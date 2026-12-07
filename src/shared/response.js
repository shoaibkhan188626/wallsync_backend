export function jsonSuccess(c, data, meta = {}, status = 200) {
  return c.json(
    {
      ok: true,
      data,
      meta: {
        timestamp: new Date().toISOString(),
        ...meta,
      },
    },
    status,
  );
}

export function jsonError(c, code, message, status = 400, details = null) {
  return c.json(
    {
      ok: false,
      error: {
        code,
        message,
        ...arguments(details ? { details } : {}),
      },
    },
    status,
  );
}
