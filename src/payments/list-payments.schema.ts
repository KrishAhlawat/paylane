import { z } from "zod";
import { ListCursor, decodeCursor } from "./list-cursor";
import { PaymentStatus } from "./payment-state-machine";

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

const statuses = Object.values(PaymentStatus) as [
  PaymentStatus,
  ...PaymentStatus[],
];

/** ISO 8601 with an explicit zone ("2026-12-01T00:00:00Z"), so "5" is never read as a date. */
const isoDate = z
  .string()
  .datetime({ offset: true })
  .transform((s) => new Date(s));

/**
 * Query string for GET /payments. Unknown parameters are rejected so a typo like
 * `staus=CAPTURED` fails loudly instead of silently returning everything.
 */
export const listPaymentsSchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_LIST_LIMIT)
      .default(DEFAULT_LIST_LIMIT),
    cursor: z
      .string()
      .max(256)
      .transform((raw, ctx): ListCursor => {
        const decoded = decodeCursor(raw);
        if (!decoded) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid cursor" });
          return z.NEVER;
        }
        return decoded;
      })
      .optional(),
    status: z.enum(statuses).optional(),
    created_gte: isoDate.optional(),
    created_lte: isoDate.optional(),
  })
  .strict()
  .refine(
    (q) => !q.created_gte || !q.created_lte || q.created_gte <= q.created_lte,
    { message: "created_gte must not be after created_lte", path: ["created_gte"] },
  );

export type ListPaymentsQuery = z.infer<typeof listPaymentsSchema>;