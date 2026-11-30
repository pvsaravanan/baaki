import type { NextRequest } from "@/server/request";
import { prisma } from "@/lib/db/db";
import { withUser } from "@/lib/request/api";
import { buildCSV } from "@/lib/io/csv";
import { startOfDay, toISODate } from "@/lib/dates";
import { buildWhere } from "@/lib/db/query";
import { buildBackup } from "@/lib/io/backup";
import { TYPE_LABELS, type TransactionType } from "@/lib/constants";

export const GET = withUser(async (user, req: NextRequest) => {
  const format = req.nextUrl.searchParams.get("format") ?? "json";
  const stamp = toISODate(new Date());

  if (format === "csv") {
    // Apply the same filter params the transactions list accepts (date range,
    // type, account, category, tag, text search, amount range).
    const where = buildWhere(user.id, req.nextUrl.searchParams);

    // The running balance shown per row must reflect each account's real
    // balance history, not one recomputed from just the filtered/exported
    // rows — so walk *every* undeleted transaction in chronological order
    // first, and only afterwards pick out the balance-after for the rows
    // that pass the filter.
    const [txns, allTxns, categories, accounts, paidBack] = await Promise.all([
      prisma.transaction.findMany({
        where,
        include: { tags: { include: { tag: true } } },
        orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      }),
      prisma.transaction.findMany({
        where: { userId: user.id, deletedAt: null },
        select: { id: true, type: true, amount: true, date: true, createdAt: true, accountId: true, transferAccountId: true },
        orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      }),
      prisma.category.findMany({ where: { userId: user.id } }),
      prisma.account.findMany({ where: { userId: user.id } }),
      // Split shares paid back into an account count toward its balance, as
      // they do in the app (see loadCalcTxns).
      prisma.splitShare.findMany({
        where: { settledAt: { not: null }, settledAccountId: { not: null }, transaction: { userId: user.id, deletedAt: null } },
        select: { amount: true, settledAt: true, settledAccountId: true },
        orderBy: { settledAt: "asc" },
      }),
    ]);
    const catName = new Map(categories.map((c) => [c.id, c.name]));
    const acctName = new Map(accounts.map((a) => [a.id, a.name]));

    const runningBalance = new Map(accounts.map((a) => [a.id, a.openingBalance]));
    const balanceAfter = new Map<string, number>();
    // A repayment counts from when it was received: before every row dated
    // later, and before rows on the same day that were entered after it.
    const paidBefore = (settledAt: Date, t: { date: Date; createdAt: Date }) => {
      const day = startOfDay(settledAt).getTime();
      return day < t.date.getTime() || (day === t.date.getTime() && settledAt <= t.createdAt);
    };
    let nextPaid = 0;
    for (const t of allTxns) {
      while (nextPaid < paidBack.length && paidBefore(paidBack[nextPaid].settledAt!, t)) {
        const s = paidBack[nextPaid++];
        runningBalance.set(s.settledAccountId!, (runningBalance.get(s.settledAccountId!) ?? 0) + s.amount);
      }
      if (t.type === "income") {
        runningBalance.set(t.accountId, (runningBalance.get(t.accountId) ?? 0) + t.amount);
      } else if (t.type === "expense" || t.type === "transfer") {
        runningBalance.set(t.accountId, (runningBalance.get(t.accountId) ?? 0) - t.amount);
      }
      if (t.type === "transfer" && t.transferAccountId) {
        runningBalance.set(t.transferAccountId, (runningBalance.get(t.transferAccountId) ?? 0) + t.amount);
      }
      // The row's own "Balance" column follows its primary account
      // (`accountId`) — the side the "Account" column already names.
      balanceAfter.set(t.id, runningBalance.get(t.accountId) ?? 0);
    }

    const headers = [
      "Sr.No",
      "Date",
      "Type",
      "Description",
      "Debit (₹)",
      "Credit (₹)",
      "Category",
      "Account",
      "To Account",
      "Tags",
      "Notes",
      "Balance (₹)",
    ];
    const isDebit = (type: string) => type === "expense" || type === "transfer";
    const rows = txns.map((t, i) => [
      String(i + 1),
      toISODate(t.date),
      TYPE_LABELS[t.type as TransactionType] ?? t.type,
      t.description,
      isDebit(t.type) ? (t.amount / 100).toFixed(2) : "",
      !isDebit(t.type) ? (t.amount / 100).toFixed(2) : "",
      t.categoryId ? catName.get(t.categoryId) ?? "" : "",
      acctName.get(t.accountId) ?? "",
      t.transferAccountId ? acctName.get(t.transferAccountId) ?? "" : "",
      t.tags.map((tt) => tt.tag.name).join("; "),
      t.notes ?? "",
      ((balanceAfter.get(t.id) ?? 0) / 100).toFixed(2),
    ]);
    const csv = buildCSV(headers, rows);
    return new Response("﻿" + csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="baaki-transactions-${stamp}.csv"`,
      },
    });
  }

  // Full backup (Settings → Data & backup), restorable with /api/backup/restore.
  const backup = await buildBackup(user.id);
  return new Response(JSON.stringify(backup, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="baaki-backup-${stamp}.json"`,
    },
  });
});
