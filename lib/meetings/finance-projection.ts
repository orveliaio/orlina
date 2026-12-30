// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { filterAsync } from "@/lib/filter-async";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { accounts, boards, cards, cardBudgetPlans, cardBudgetPositions, type User } from "@/lib/db/schema";
import { canAccessBoard } from "@/lib/authz";
import { getVisibleFieldKeysForBoards } from "@/lib/board-fields";
import {financeMotionFields,renderFinanceMotion} from "./finance-motion";
import { budgetPlanMotionValues } from "@/lib/card-budget-plan";
import { formatCents } from "@/lib/money";

export type FinanceDetails = { cardId:number; applicant:string; account:string; budgetTitle:string; amount:string };
/** Never copy source data into shared TOP content. Re-evaluate board and field visibility on every read/export. */
export async function projectFinanceTopics<T extends {title:string;isFinanceItem:boolean;financeCardId:number|null;motion?:string}>(user:User,topics:T[]):Promise<(T&{financeDetails?:FinanceDetails})[]> {
  const ids=topics.flatMap(t=>t.isFinanceItem&&t.financeCardId!=null?[t.financeCardId]:[]);
  if(!ids.length)return topics.map(t=>t.isFinanceItem?{...t,title:"Finanzantrag (nicht mehr verfügbar)",...(t.motion!==undefined?{motion:renderFinanceMotion(t.motion,{})}:{})}:t);
  const rows=await db.select({card:cards,board:boards}).from(cards).innerJoin(boards,trashAnd(activeRows.boards, eq(boards.id,cards.boardId))).where(trashAnd(activeRows.cards, inArray(cards.id,ids)));
  const result=new Map<number,{title:string;financeDetails:FinanceDetails;values:Record<string,string>}>();
  const shown=await filterAsync([...new Map(rows.map(r=>[r.board.id,r.board])).values()],board=>canAccessBoard(user,board)),shownIds=new Set(shown.map(board=>board.id));
  // Angaben aller zugänglichen Anträge gesammelt laden, nicht je TOP.
  const shownCards=rows.filter(row=>shownIds.has(row.board.id)).map(row=>row.card),cardIds=shownCards.map(card=>card.id);
  const [visibleFields,allPositions,plans]=cardIds.length?await Promise.all([
    getVisibleFieldKeysForBoards([...shownIds]),
    db.select().from(cardBudgetPositions).where(trashAnd(activeRows.cardBudgetPositions, inArray(cardBudgetPositions.cardId,cardIds))),
    db.select().from(cardBudgetPlans).where(trashAnd(activeRows.cardBudgetPlans, inArray(cardBudgetPlans.cardId,cardIds))),
  ]):[new Map<number,Set<string>>(),[],[]];
  const usedAccounts=[...new Set([...shownCards.map(card=>card.accountId),...allPositions.map(row=>row.accountId),...plans.flatMap(plan=>plan.allocations.map(row=>row.accountId))].filter((id):id is number=>id!=null))];
  const allAccounts=usedAccounts.length?await db.select({id:accounts.id,name:accounts.name,active:sql<boolean>`${activeRows.accounts}`}).from(accounts).where(inArray(accounts.id,usedAccounts)).orderBy(accounts.id):[];
  for(const board of shown) {
    const fields=visibleFields.get(board.id)!;
    if (board.isApplicationBoard) fields.add("planned_budget");
    for(const {card} of rows.filter(r=>r.board.id===board.id)) {
      const positions=card.budgetMode==="positions"?allPositions.filter(row=>row.cardId===card.id):[];
      const accountIds=fields.has("account")?(positions.length?positions.map(p=>p.accountId):card.accountId?[card.accountId]:[]):[];
      const accountRows=allAccounts.filter(account=>account.active&&accountIds.includes(account.id));
      const plan = board.isApplicationBoard ? plans.find((row) => row.cardId === card.id) : undefined;
      const planValues = budgetPlanMotionValues(plan?.allocations ?? []);
      // Konto und Haushaltstitel stehen auf Antragsboards in der Einplanung. Die alten Kartenfelder gibt es
      // auf neuen Boards nicht mehr; ohne Einplanung ist dort noch nichts zugeordnet.
      const planned = plan?.allocations.length ? plan.allocations : null, plannedOnly = board.isApplicationBoard && !board.legacyFinanceFields;
      const plannedIds = [...new Set((planned ?? []).flatMap((row) => row.accountId ?? []))];
      const plannedAccounts = allAccounts.filter((account) => plannedIds.includes(account.id));
      const values:Record<string,string>={};
      for(const field of financeMotionFields){
        let value="";
        if(field.field&&!fields.has(field.field)){values[field.key]="Nicht freigegeben";continue;}
        switch(field.key){
          case "planned_budget":
          case "planned_budget_total":
          case "planned_budget_titles":value=planValues[field.key];break;
          case "title":value=card.title;break;
          case "number":value=card.number??"";break;
          case "applicant":value=card.applicant;break;
          case "requested_amount":value=formatCents(card.requestedAmount);break;
          case "approved_amount":value=formatCents(card.approvedAmount);break;
          case "actual_amount":value=formatCents(card.actualAmount);break;
          case "account":value=accountRows.map(a=>a.name).join(", ");break;
          case "budget_title":value=[...new Set(positions.length?positions.map(p=>p.budgetTitle):[card.budgetTitle])].filter(Boolean).join(", ");break;
          case "decision_ref":value=card.decisionRef??"";break;
          case "notes":value=card.notes??"";break;
          case "applicant_note":value=card.applicantNote??"";break;
          default:{const dates={deadline:card.deadline,meeting:card.meeting,instruction_date:card.instructionDate,transfer_date:card.transferDate};const date=dates[field.key];value=date?date.split("-").reverse().join("."):"";}
        }
        values[field.key]=value||"—";
      }
      result.set(card.id,{values,title:[fields.has("number")?card.number:null,card.title].filter(Boolean).join(" "),financeDetails:{cardId:card.id,
        applicant:fields.has("applicant")?card.applicant||"—":"Nicht freigegeben",
        account:planned?plannedIds.flatMap(id=>plannedAccounts.find(a=>a.id===id)?.name??[]).join(", ")||"—":plannedOnly?"—":fields.has("account")?accountRows.map(a=>a.name).join(", ")||"—":"Nicht freigegeben",
        budgetTitle:planned?[...new Set(planned.map(row=>row.budgetTitle))].filter(Boolean).join(", ")||"—":plannedOnly?"—":fields.has("budget_title")?[...new Set(positions.length?positions.map(p=>p.budgetTitle):[card.budgetTitle])].filter(Boolean).join(", ")||"—":"Nicht freigegeben",
        amount:fields.has("requested_amount")?formatCents(card.requestedAmount)||"—":"Nicht freigegeben"}});
    }
  }
  return topics.map(t=>{
    if(!t.isFinanceItem)return t;
    const projected=t.financeCardId!=null?result.get(t.financeCardId):undefined;
    return {...t,title:projected?.title??"Finanzantrag (kein Zugriff oder nicht mehr verfügbar)",financeCardId:projected?t.financeCardId:null,
      ...(projected?{financeDetails:projected.financeDetails}:{}),
      ...(t.motion!==undefined?{motion:renderFinanceMotion(t.motion,projected?.values??{})}:{})};
  });
}
