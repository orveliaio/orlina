// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { and, asc, eq } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { db } from "@/lib/db";
import { cards, attachments, cardBudgetPlans, cardBudgetPositions, type User } from "@/lib/db/schema";
import { getBoardById, canAccessBoard } from "@/lib/authz";
import { getVisibleFieldKeys } from "@/lib/board-fields";
import { activeRows } from "@/lib/trash-visibility";
import { isCardAttachmentVisible } from "@/lib/card-attachment-visibility";
import { absPath } from "@/lib/attachments";
import { verifyStoredApplicationPdf } from "@/lib/application-portal/verify";
import { formatCents } from "@/lib/money";
import { ReportPdf } from "./pdf";
import { portalCoverRows } from "@/lib/application-portal/report";
import { requireMeeting, visibleTopics } from "@/lib/meetings/access";
import { agendaTopics } from "@/lib/meetings/agenda";
import { currentResultProtocol, protocolBytes } from "@/lib/meetings/result-protocol";
import { getFinanceBoardById, canAccessFinanceBoard } from "@/lib/finance";
import { loadFinanceData } from "@/lib/finance-data";
import { z } from "zod";
export const applicationReportOptionsSchema=z.object({year:z.number().int(),month:z.number().int().nullable(),financeBoardId:z.number().int().positive().nullable(),modules:z.array(z.enum(["applications","protocols"])).min(1).max(2).refine(items=>new Set(items).size===items.length)}).strict();

async function addApplications(report:ReportPdf,user:User,ids:number[]) {
  for(const id of [...new Set(ids)]){
    const [card]=await db.select().from(cards).where(and(activeRows.cards,eq(cards.id,id)));const board=card?await getBoardById(card.boardId):null;
    if(!card||!board||!await canAccessBoard(user,board)){await report.facts("Antrag nicht freigegeben","Zugriffsgrenze",[["Hinweis","Der Quellantrag oder seine Unterlagen sind für dich nicht verfügbar."]]);continue;}
    const visible=await getVisibleFieldKeys(board.id),number=visible.has("number")?card.number??"Ohne Antragsnummer":"Antrag";
    const [plan]=board.isApplicationBoard?await db.select().from(cardBudgetPlans).where(and(activeRows.cardBudgetPlans,eq(cardBudgetPlans.cardId,id))):[];
    const positions=card.budgetMode==="positions"?await db.select().from(cardBudgetPositions).where(and(activeRows.cardBudgetPositions,eq(cardBudgetPositions.cardId,id))):[];
    const amount=plan?plan.allocations.reduce((sum,p)=>sum+p.amount,0):visible.has("approved_amount")?(positions.length?positions.reduce((sum,p)=>sum+(p.approvedAmount??0),0):card.approvedAmount):null;
    const files=(await db.select().from(attachments).where(and(activeRows.attachments,eq(attachments.cardId,id))).orderBy(asc(attachments.id))).filter(file=>["decision","finance_request","annex_a","annex_b","student_card"].includes(file.kind)&&isCardAttachmentVisible(file,visible));
    // Antragsportal: Deckblatt → Antragsbescheid (ungesperrt als Entwurf gekennzeichnet) → eingereichter Antrag.
    const cover=await portalCoverRows(card,visible);
    if(cover){
      await report.facts(`${number} / ${card.title}`,board.name,[...cover,["Unterlagen",files.map(f=>f.kind==="decision"&&!card.lockedAt?`${f.filename} (Entwurf)`:f.filename).join("\n")||"Keine freigegebenen Antragsunterlagen vorhanden"]],1);
    }else await report.facts(`${number} / ${card.title}`,board.name,[
      ["Antragsnummer",number],["Antragsteller",visible.has("applicant")?card.applicant:"Nicht freigegeben"],["Genehmigter / eingeplanter Betrag",amount==null?"Nicht freigegeben":formatCents(amount)],
      ["Beantragter Betrag",visible.has("requested_amount")?formatCents(card.requestedAmount):"Nicht freigegeben"],
      ["Haushaltstitel",plan?plan.allocations.map(p=>`${p.budgetTitle}: ${formatCents(p.amount)}`).join("\n"):visible.has("budget_title")?(positions.length?positions.map(p=>p.budgetTitle).filter(Boolean).join(", "):card.budgetTitle)||"-":"Nicht freigegeben"],
      ["Beschlussreferenz",visible.has("decision_ref")?card.decisionRef||"-":"Nicht freigegeben"],
      ["Unterlagen",files.map(f=>f.filename).join("\n")||"Keine freigegebenen Antragsunterlagen vorhanden"],
    ],1);
    const order=["decision","finance_request","annex_a","annex_b","student_card"];
    for(const file of files.sort((a,b)=>order.indexOf(a.kind)-order.indexOf(b.kind)||a.id-b.id)){
      let bytes: Buffer;
      try { bytes = await readFile(absPath(file.path)); }
      catch { await report.unreadable(file.filename, 2); continue; }
      if (file.mime === "application/pdf" && !(await verifyStoredApplicationPdf(file.id, bytes))) {
        await report.unreadable(`${file.filename} (Prüfsumme weicht ab)`, 2);
        continue;
      }
      if(file.mime==="application/pdf")await report.append(bytes,file.kind==="decision"&&!card.lockedAt?`Antragsbescheid (Entwurf) – ${file.filename}`:file.filename,2);
      else{
        // Nur echte PNG-/JPEG-Rasterbilder verarbeiten: kein SVG/SVGZ über librsvg/libxml2 bei öffentlichen Ausweis-Uploads.
        const isPng=bytes.length>=8&&bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47&&bytes[4]===0x0d&&bytes[5]===0x0a&&bytes[6]===0x1a&&bytes[7]===0x0a;
        const isJpeg=bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff;
        let image:Buffer|null=null;
        if(file.mime.startsWith("image/")&&(isPng||isJpeg)){
          try{
            const pipeline=sharp(bytes,{limitInputPixels:40_000_000});
            const meta=await pipeline.metadata();
            if((meta.format==="png"||meta.format==="jpeg")&&(meta.pages??1)<=1){
              image=await pipeline.rotate().resize({width:2400,height:2400,fit:"inside",withoutEnlargement:true}).png().toBuffer();
            }
          }catch{image=null;}
        }
        if(image)await report.image(image,"image/png",file.filename);else await report.unreadable(file.filename,2);
      }
    }
  }
}
export async function buildMeetingApplications(user:User,id:number,modules:("applications"|"protocols")[]) {
  const meeting=await requireMeeting(user,id),topics=agendaTopics(await visibleTopics(user,id),meeting),ids=topics.flatMap(t=>t.isFinanceItem&&t.financeCardId!=null&&["scheduled","treated"].includes(t.state)&&(t.parentId==null||["scheduled","treated"].includes(topics.find(p=>p.id===t.parentId)?.state??""))?[t.financeCardId]:[]),report=await ReportPdf.create(`Sitzungsunterlagen ${meeting.title}`);
  report.cover("Finanzanträge und Sitzungsunterlagen",`${meeting.committee} / ${meeting.title}`,[`${ids.length} zugängliche Finanzanträge in Tagesordnungsreihenfolge`,...modules.map((m,i)=>`${i+1}. ${m==="applications"?"Finanzanträge und Anlagen":"Ergebnisprotokoll"}`)]);
  for(const section of modules){if(section==="applications"){report.cover("Finanzanträge und Anlagen",meeting.title,["Je Antrag: Deckblatt, Antragsbescheid, Finanzantrag, Anlage A, Anlage B und Studierendenausweis, soweit vorhanden und freigegeben."]);await addApplications(report,user,ids);if(!ids.length)await report.facts("Keine Finanzanträge",meeting.title,[["Hinweis","In der zugänglichen Tagesordnung sind keine Finanzanträge eingeplant."]]);}else{report.cover("Ergebnisprotokoll",meeting.title);const protocol=await currentResultProtocol(id);if(!protocol)throw new Error("Für diese Sitzung wurde noch kein Ergebnisprotokoll hochgeladen. Wähle nur Finanzanträge oder lade zuerst das Protokoll hoch.");await report.append(await protocolBytes(protocol),protocol.filename,1);}}
  return report.finish();
}
export async function buildFinanceApplications(user:User,id:number) {
  const fb=await getFinanceBoardById(id);if(!fb||!await canAccessFinanceBoard(user,fb))throw new Error("Kein Zugriff auf die Finanzübersicht.");
  const data=await loadFinanceData(fb),report=await ReportPdf.create(`Antragsunterlagen ${fb.name}`);
  report.cover("Antragsunterlagen",fb.name,[`${data.cardRows.length} Anträge aus der Antragsübersicht`,"Je Antrag: Deckblatt, Antragsbescheid, Finanzantrag, Anlage A, Anlage B und Studierendenausweis, soweit vorhanden und freigegeben."]);
  report.cover("Finanzanträge und Anlagen",fb.name);
  await addApplications(report,user,data.cardRows.map(c=>c.id));if(!data.cardRows.length)await report.facts("Keine Anträge",fb.name,[["Hinweis","In dieser Finanzübersicht sind keine Anträge vorhanden."]]);
  return report.finish();
}
