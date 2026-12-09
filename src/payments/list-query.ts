import { ListCursor, encodeCursor } from "./list-cursor";
import { ListPaymentsQuery } from "./list-payments.schema";
import { PaymentStatus } from "./payment-state-machine";

/** Structurally compatible with Prisma's `PaymentWhereInput`, so no generated types are needed here. */
export interface PaymentListWhere {
  merchantId: string;
  status?: PaymentStatus;
  createdAt?: { gte?: Date; lte?: Date };
  OR?: Array<{ createdAt: { lt: Date } } | { createdAt: Date; id: { lt: string } }>;
}

export interface PaymentListQuery {
  where: PaymentListWhere;
  orderBy: [{ createdAt: "desc" }, { id: "desc" }];
  take: number;
}

/**
 * Newest first, resuming strictly after the cursor row:
 *   createdAt < c.createdAt  OR  (createdAt = c.createdAt AND id < c.id)
 * This is keyset pagination. Unlike OFFSET it stays fast on deep pages and does not
 * skip or repeat rows when new payments arrive between requests.
 *
 * Fetches one row more than asked for; that extra row only tells us whether another page exists.
 */
export function buildListQuery(
  merchantId: string,
  q: ListPaymentsQuery,
): PaymentListQuery {
  const where: PaymentListWhere = { merchantId };

  if (q.status) where.status = q.status;

  if (q.created_gte || q.created_lte) {
    where.createdAt = {};
    if (q.created_gte) where.createdAt.gte = q.created_gte;
    if (q.created_lte) where.createdAt.lte = q.created_lte;
  }

  if (q.cursor) {
    where.OR = [
      { createdAt: { lt: q.cursor.createdAt } },
      { createdAt: q.cursor.createdAt, id: { lt: q.cursor.id } },
    ];
  }

  return {
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1,
  };
}

export interface ListPage<T> {
  object: "list";
  data: T[];
  has_more: boolean;
  /** Pass as `cursor` to get the next page. Null on the last page. */
  next_cursor: string | null;
}

/** Turns the rows fetched with `take: limit + 1` into one page. */
export function toListPage<R extends ListCursor, T>(
  rows: R[],
  limit: number,
  map: (row: R) => T,
): ListPage<T> {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  return {
    object: "list",
    data: pageRows.map(map),
    has_more: hasMore,
    next_cursor:
      hasMore && last
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null,
  };
}