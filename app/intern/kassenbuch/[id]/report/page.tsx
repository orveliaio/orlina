// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { filterAsync } from "@/lib/filter-async";
import { notFound } from "next/navigation";
import { BackLink } from "@/components/ui/BackLink";
import { and, eq, or } from "drizzle-orm";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { financeBoards } from "@/lib/db/schema";
import { canAccessFinanceBoard } from "@/lib/finance";
import { requireCashbook } from "@/lib/cashbook/access";
import { activeRows } from "@/lib/trash-visibility";
import { ReportBuilder } from "@/components/reports/ReportBuilder";
export default async function CashbookReportPage({params}:{params:Promise<{id:string}>}) {
 const user=await requireUser(),access=await requireCashbook(user,Number((await params).id)).catch(()=>null);if(!access)notFound();const {book,permission}=access;if(permission==="office")return <p className="card p-5">Reports benötigen mindestens lesenden Kassenbuchzugriff.</p>;
 const candidates=await db.select().from(financeBoards).where(and(activeRows.financeBoards,or(and(eq(financeBoards.legacySources,true),eq(financeBoards.cashbookId,book.id)),book.financeBoardId?eq(financeBoards.id,book.financeBoardId):undefined,book.accountId!=null?and(eq(financeBoards.legacySources,false),eq(financeBoards.accountId,book.accountId),eq(financeBoards.year,book.year)):undefined)));const finance=(await filterAsync(candidates,fb=>canAccessFinanceBoard(user,fb))).map(fb=>({id:fb.id,name:fb.name}));
 return <div className="mx-auto max-w-7xl space-y-6"><BackLink href={`/intern/kassenbuch/${book.id}`}>{book.name}</BackLink><header><p className="text-sm font-medium text-brand-700">Kassenbuch / Reportstudio</p><h1 className="mt-2 text-2xl font-bold">Report erstellen</h1><p className="mt-3 max-w-3xl text-slate-600">Vom Monatsüberblick bis zur vollständigen Belegsammlung: Stelle deinen Report zusammen und bestimme die Reihenfolge.</p></header><ReportBuilder period fixedYear={book.year} endpoint={`/intern/kassenbuch/${book.id}/report/pdf`} financeBoards={finance} defaultFinanceBoardId={finance.find(f=>f.id===book.financeBoardId)?.id??finance[0]?.id} initialModules={[{id:"ledger",title:"Kassenbucheinträge",description:"Alle Buchungsstände im Zeitraum und Hinweise auf noch fehlende Buchungstage.",selected:true},{id:"titles",title:"Ausgaben nach Haushaltstitel",description:"Effektive Ausgaben, prozentuale Anteile und grafische Verteilung."},{id:"budget",title:"Haushaltsplan und Budgetverbrauch",description:"HHP-Ansatz, kumulierte tatsächliche Ausgaben, Restbudget und Zeitvergleich."},{id:"documents",title:"Buchungsvorgänge und Belege",description:"Je Buchung zuerst der Buchungsbeleg, danach Antrag, Anlagen, Anweisung und Quittungen."},{id:"protocols",title:"Ergebnisprotokolle",description:"Alle zugehörigen Protokolle einmalig in einem eigenen Bereich."}]}/></div>;
}
