import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { ApiKeyGuard, AuthedRequest } from "../auth/api-key.guard";
import { hashRequest } from "../idempotency/request-hash";
import { createPaymentSchema } from "./create-payment.schema";
import { PaymentsService } from "./payments.service";
import { refundPaymentSchema } from "./refund-payment.schema";
import { listPaymentsSchema } from "./list-payments.schema";

/** Printable ASCII without spaces, 1-255 chars (UUIDs and similar work well). */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

function assertIdempotencyKey(key: string | undefined): asserts key is string {
  if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new BadRequestException(
      "Idempotency-Key header is required (1-255 printable characters, no spaces)",
    );
  }
}

@Controller("payments")
@UseGuards(ApiKeyGuard)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post()
  async create(
    @Req() req: AuthedRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertIdempotencyKey(idempotencyKey);

    // Validate before touching the database so malformed requests never consume a key.
    const parsed = createPaymentSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        message: "Invalid request body",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }

    const result = await this.payments.create({
      merchant: req.merchant,
      idempotencyKey,
      requestHash: hashRequest("POST", "/payments", parsed.data),
      input: parsed.data,
    });

    res.status(result.status);
    if (result.replayed) {
      res.setHeader("Idempotent-Replayed", "true");
    }
    return result.body;
  }

  @Post(":id/capture")
  async capture(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertIdempotencyKey(idempotencyKey);
    const result = await this.payments.capture({
      merchantId: req.merchant.id,
      paymentId: id,
      idempotencyKey,
      requestHash: hashRequest("POST", `/payments/${id}/capture`, {}),
    });
    res.status(result.status);
    if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
    return result.body;
  }

  @Post(":id/void")
  async void(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertIdempotencyKey(idempotencyKey);
    const result = await this.payments.void({
      merchantId: req.merchant.id,
      paymentId: id,
      idempotencyKey,
      requestHash: hashRequest("POST", `/payments/${id}/void`, {}),
    });
    res.status(result.status);
    if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
    return result.body;
  }

  @Post(":id/refunds")
  async refund(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertIdempotencyKey(idempotencyKey);
    const parsed = refundPaymentSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        "amount must be a positive integer in paise",
      );
    }
    const result = await this.payments.refund({
      merchantId: req.merchant.id,
      paymentId: id,
      idempotencyKey,
      requestHash: hashRequest("POST", `/payments/${id}/refunds`, parsed.data),
      amount: parsed.data.amount,
    });
    res.status(result.status);
    if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
    return result.body;
  }

  @Get()
  list(@Req() req: AuthedRequest, @Query() query: unknown) {
    const parsed = listPaymentsSchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        message: "Invalid query parameters",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    return this.payments.list(req.merchant.id, parsed.data);
  }

  @Get(":id")
  get(@Req() req: AuthedRequest, @Param("id") id: string) {
    return this.payments.get(req.merchant.id, id);
  }
}
