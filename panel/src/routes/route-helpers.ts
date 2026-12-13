/** Small helpers shared by route modules. */

/** Client IP for audit rows (x-forwarded-for first hop or null). */
export function ipOf(c: { req: { header(name: string): string | undefined } }): string | null {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}
