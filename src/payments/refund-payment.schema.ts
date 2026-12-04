import { z } from "zod";
import { MAX_AMOUNT } from "./create-payment.schema";

export const refundPaymentSchema = z
  .object({ amount: z.number().int().positive().max(MAX_AMOUNT) })
  .strict();