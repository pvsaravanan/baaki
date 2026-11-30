import type { NextRequest } from "@/server/request";
import { prisma } from "@/lib/db/db";
import { json, NotFoundError, withUser } from "@/lib/request/api";
import { assertAccountsOwned, assertCategoriesOwned } from "@/lib/request/ownership";
import { recurringSchema } from "@/lib/request/validation";
import { loadRecurring } from "@/lib/db/queries";
import { computeNextOccurrence } from "@/lib/transactions/recurring";
import { addDays, fromISODate, startOfDay } from "@/lib/dates";
import type { Frequency } from "@/lib/constants";

type Ctx = { params: Promise<{ id: string }> };

async function owned(userId: string, id: string) {
  const r = await prisma.recurringTransaction.findFirst({ where: { id, userId } });
  if (!r) throw new NotFoundError("Recurring transaction not found");
  return r;
}

export const PATCH = withUser(async (user, req: NextRequest, ctx: Ctx) => {
  const { id } = await ctx.params;
  const existing = await owned(user.id, id);
  const input = recurringSchema.parse(await req.json());

  // SECURITY: the rule being owned does not make its new foreign keys owned.
  await assertAccountsOwned(user.id, [input.accountId, input.transferAccountId]);
  await assertCategoriesOwned(user.id, [input.categoryId]);

  const startDate = fromISODate(input.startDate)!;
  // Recompute the next occurrence if schedule fields changed.
  const scheduleChanged =
    startDate.getTime() !== existing.startDate.getTime() ||
    input.frequency !== existing.frequency ||
    input.interval !== existing.interval;
  // Resuming a paused rule starts from today: occurrences that fell due while
  // it was paused are skipped, not posted all at once.
  const resumed = input.isActive && !existing.isActive;
  // Never land on (or before) an occurrence that was already posted, or it
  // would post a second time.
  const today = startOfDay(new Date());
  const afterLastPosted = existing.lastPostedDate ? addDays(startOfDay(existing.lastPostedDate), 1) : null;
  const from = afterLastPosted && afterLastPosted > today ? afterLastPosted : today;
  const next = scheduleChanged || resumed
    ? computeNextOccurrence(startDate, input.frequency as Frequency, input.interval, from)
    : existing.nextOccurrence;

  await prisma.recurringTransaction.update({
    where: { id },
    data: {
      name: input.name,
      type: input.type,
      amount: input.amount,
      categoryId: input.type === "transfer" ? null : input.categoryId ?? null,
      accountId: input.accountId,
      transferAccountId: input.type === "transfer" ? input.transferAccountId ?? null : null,
      notes: input.notes ?? null,
      frequency: input.frequency,
      interval: input.interval,
      startDate,
      endDate: input.endDate ? fromISODate(input.endDate) : null,
      nextOccurrence: next,
      isActive: input.isActive,
      autoPost: input.autoPost,
    },
  });
  return json({ recurring: await loadRecurring(user.id) });
});

export const DELETE = withUser(async (user, _req: NextRequest, ctx: Ctx) => {
  const { id } = await ctx.params;
  await owned(user.id, id);
  // Detach any posted transactions, then delete the rule.
  await prisma.$transaction([
    prisma.transaction.updateMany({ where: { recurringId: id }, data: { recurringId: null } }),
    prisma.recurringTransaction.delete({ where: { id } }),
  ]);
  return json({ recurring: await loadRecurring(user.id) });
});
