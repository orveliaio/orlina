// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { requireUser } from "@/lib/auth";
import { requireCashbook } from "@/lib/cashbook/access";
import { getCashbookBudgetTitles } from "@/lib/budget-title-catalog";
import { MAX_INCOME_DOCUMENTS } from "@/lib/cashbook/income";
import { BackLink } from "@/components/ui/BackLink";
import { IncomeEditor } from "@/components/cashbook/IncomeEditor";
export default async function NewIncome({ params }: { params: Promise<{ id: string }> }) {
    const user = await requireUser();
    let access;
    try { access = await requireCashbook(user, Number((await params).id), "write"); }
    catch { return <div className="card space-y-2 p-5"><h1 className="text-base font-semibold text-primary">Kein Zugriff</h1><p className="text-sm text-secondary">Sie haben nicht die nötigen Rechte, um in diesem Kassenbuch Einnahmen zu buchen.</p></div>; }
    const { book } = access;
    return <div className="mx-auto max-w-4xl space-y-5">
        <div><BackLink href={`/intern/kassenbuch/${book.id}`}>{book.name}</BackLink><h1 className="text-2xl font-bold text-primary">Einnahme buchen</h1></div>
        <IncomeEditor bookId={book.id} year={book.year} titles={await getCashbookBudgetTitles(book, "income")} maxDocuments={MAX_INCOME_DOCUMENTS}/>
    </div>;
}
