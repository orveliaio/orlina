// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { asResourceViewer } from "@/lib/system-user";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { processState } from "@/lib/process-state";
import { attachments, boards, cards, cardMeetingLinks, cashbooks, cashbookEntries, cashbookSupplements, cashbookDocumentJobs, cashbookActivity, cashbookSupplementArchives, meetingAreas, meetings, meetingResultProtocols, users, type User } from "@/lib/db/schema";
import { activeRows } from "@/lib/trash-visibility";
import { absPath } from "@/lib/attachments";
import { sanitizeFileSegment } from "@/lib/attachment-organization";
import { canAccessBoard } from "@/lib/authz";
import { getVisibleFieldKeys } from "@/lib/board-fields";
import { isCardAttachmentVisible } from "@/lib/card-attachment-visibility";
import { requireMeeting } from "@/lib/meetings/access";
import { berlinInputDate } from "@/lib/meetings/validation";
import { formatDateTime } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import type { CashbookFile, CashbookMeetingSnapshot } from "@/lib/cashbook-types";
import { copyAttachment, publishCopy, verifyCashbookFiles } from "./source-files";
import { requireCashbook, requireCashbookEntry } from "./access";
import { ReportPdf } from "@/lib/reports/pdf";
import { reportErrorMessage } from "@/lib/reports/errors";
const digest=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
/** Layout version of the generated Buchungsbeleg. Raising it lets every posted, dated entry receive a newly rendered voucher; earlier vouchers remain as former versions. */
const VOUCHER_LAYOUT=3,INCOME_VOUCHER_LAYOUT=4;

/** Unterlagenstand beliebig vieler Vorgänge in je einer Abfrage (Buchungsübersicht, Exporte). */
export async function cashbookDocumentStates(entryIds:number[]) {
  const supplements=entryIds.length?await db.select().from(cashbookSupplements).where(inArray(cashbookSupplements.entryId,entryIds)):[];
  const jobs=entryIds.length?await db.select().from(cashbookDocumentJobs).where(inArray(cashbookDocumentJobs.entryId,entryIds)):[];
  const supplementOf=new Map(supplements.map(row=>[row.entryId,row])),jobOf=new Map(jobs.map(row=>[row.entryId,row]));
  return new Map(entryIds.map(id=>{const supplement=supplementOf.get(id);return [id,{meeting:supplement?.meeting??null,overrideId:supplement?.meetingOverrideId??null,revision:supplement?.revision??-1,files:supplement?.files??[],error:jobOf.get(id)?.lastError??null}];}));
}
export async function cashbookDocumentState(entryId:number) { return (await cashbookDocumentStates([entryId])).get(entryId)!; }
export async function entriesWithDocuments<T extends {id:number;files:CashbookFile[]}>(entries:T[]) { const states=await cashbookDocumentStates(entries.map(entry=>entry.id)); return entries.map(entry=>{const state=states.get(entry.id)!;return {...entry,files:[...entry.files,...state.files],meeting:state.meeting,documentState:state};}); }
export async function entryWithDocuments<T extends {id:number;files:CashbookFile[]}>(entry:T) { return (await entriesWithDocuments([entry]))[0]; }

export async function setCashbookMeeting(user:User,entryId:number,meetingId:number|null,revision:number) {
  const {entry,book}=await requireCashbookEntry(user,entryId);await requireCashbook(user,book.id,"write");
  const meeting=meetingId==null?null:await requireMeeting(user,meetingId);
  await db.transaction(async tx=>{
    if(meeting){await tx.select().from(meetingAreas).where(eq(meetingAreas.id,meeting.areaId)).for("share");await tx.select().from(meetings).where(and(activeRows.meetings,eq(meetings.id,meeting.id))).for("share");await requireMeeting(user,meeting.id);}
    const [lockedBook]=await tx.select().from(cashbooks).where(and(activeRows.cashbooks,eq(cashbooks.id,book.id))).for("share");
    if(!lockedBook)throw new Error("Kassenbuch nicht verfügbar.");
    if(lockedBook.closedAt)throw new Error("Dieses Kassenbuch ist für das Haushaltsjahr gesperrt.");
    const [actor]=await tx.select().from(users).where(eq(users.id,user.id)).for("share");if(!actor?.isActive)throw new Error("Kein aktiver Schreibzugriff.");await requireCashbook(actor,book.id,"write");
    const [lockedEntry]=await tx.select().from(cashbookEntries).where(and(activeRows.cashbookEntries,eq(cashbookEntries.id,entryId))).for("update");
    if(!lockedEntry||lockedEntry.cashbookId!==book.id)throw new Error("Der Vorgang wurde zwischenzeitlich geändert. Bitte neu laden.");
    await tx.execute(sql`select queue_cashbook_documents(${entryId})`);
    const [current]=await tx.select().from(cashbookSupplements).where(eq(cashbookSupplements.entryId,entryId)).for("update");
    if((current?.revision??-1)!==revision)throw new Error("Die Sitzungszuordnung wurde geändert. Bitte neu laden.");
    await tx.insert(cashbookSupplements).values({entryId,meetingOverrideId:meetingId,revision:revision+1}).onConflictDoUpdate({target:cashbookSupplements.entryId,set:{meetingOverrideId:meetingId,revision:revision+1}});
    await tx.insert(cashbookActivity).values({cashbookId:book.id,entryId,userId:user.id,type:"meeting_link",detail:{before:current?.meeting??null,after:meeting?{title:meeting.title}:null,comment:meeting?"Sitzung manuell verknüpft":"Sitzung wieder aus dem Antrag übernehmen"}});
  });
  // Die Zuordnung ist gespeichert; fehlgeschlagene Ergänzungen wiederholt der Hintergrundlauf.
  await syncCashbookDocuments(entry.id).catch(()=>{});
}

/**
 * Begrenzt gleichzeitige Buchungsbeleg-Synchronisierungen ohne gehaltene DB-Pool-Verbindungen
 * während Datei-I/O und Chromium-Rendering; die finale Publikation sichert Revisionen atomar per FOR UPDATE.
 */
const MAX_DOCUMENT_SYNC_PARALLEL = 3;
const MAX_DOCUMENT_SYNC_ATTEMPTS = 5;
const REVISION_CONFLICT = "cashbook-document-revision-conflict";
const docSyncState = processState("cashbook-document-sync", () => ({
  inFlight: new Map<number, Promise<void>>(),
  active: 0,
  waiting: [] as (() => void)[],
}));

async function acquireDocSyncSlot(): Promise<void> {
  if (docSyncState.active < MAX_DOCUMENT_SYNC_PARALLEL) {
    docSyncState.active++;
    return;
  }
  await new Promise<void>((resolve) => docSyncState.waiting.push(resolve));
}

function releaseDocSyncSlot(): void {
  const next = docSyncState.waiting.shift();
  if (next) {
    next();
    return;
  }
  docSyncState.active = Math.max(0, docSyncState.active - 1);
}

/** Files are prepared without DB connections or row locks; queue + source revisions protect the publication. */
export async function syncCashbookDocuments(entryId:number): Promise<void> {
  // Laufende Synchronisierung für denselben Vorgang abwarten statt sofort leer zurückzukehren,
  // damit Exporte/Archivierung niemals den noch unfertigen Beleg verpassen.
  for (let round = 0; round < 3; round++) {
    const existing = docSyncState.inFlight.get(entryId);
    if (existing) {
      await existing;
      const [pending] = await db.select({ revision: cashbookDocumentJobs.revision, completedRevision: cashbookDocumentJobs.completedRevision }).from(cashbookDocumentJobs).where(eq(cashbookDocumentJobs.entryId, entryId));
      if (!pending || pending.completedRevision >= pending.revision) return;
      continue;
    }
    const task = runCashbookDocumentSync(entryId);
    docSyncState.inFlight.set(entryId, task);
    try {
      await task;
    } finally {
      if (docSyncState.inFlight.get(entryId) === task) docSyncState.inFlight.delete(entryId);
    }
    return;
  }
}

async function runCashbookDocumentSync(entryId:number): Promise<void> {
  for (let attempt = 0; attempt < MAX_DOCUMENT_SYNC_ATTEMPTS; attempt++) {
    const [job]=await db.select().from(cashbookDocumentJobs).where(eq(cashbookDocumentJobs.entryId,entryId));
    if(!job||job.completedRevision>=job.revision)return;
    await acquireDocSyncSlot();
    try {
      const [row]=await db.select({entry:cashbookEntries,book:cashbooks}).from(cashbookEntries).innerJoin(cashbooks,eq(cashbooks.id,cashbookEntries.cashbookId)).where(and(activeRows.cashbookEntries,eq(cashbookEntries.id,entryId)));if(!row)return;
      const {entry,book}=row, state=await cashbookDocumentState(entryId);
      const [link]=entry.data.cardId==null?[]:await db.select().from(cardMeetingLinks).where(eq(cardMeetingLinks.cardId,entry.data.cardId));
      const meetingId=state.overrideId??link?.meetingId??null;
      const [meetingRow]=meetingId==null?[]:await db.select({meeting:meetings,area:meetingAreas}).from(meetings).innerJoin(meetingAreas,eq(meetingAreas.id,meetings.areaId)).where(and(activeRows.meetings,eq(meetings.id,meetingId)));
      const snapshot:CashbookMeetingSnapshot|null=meetingRow?{id:meetingRow.meeting.id,title:meetingRow.meeting.title,area:meetingRow.area.name,date:meetingRow.meeting.startsAt?berlinInputDate(meetingRow.meeting.startsAt).slice(0,10):null}:null;
      const files:CashbookFile[]=state.files.filter(f=>!f.obsolete&&["annex_a","annex_b"].includes(f.kind)&&f.sourceCardId===entry.data.cardId);
      // Retroactive annex copies use the book owner's current board + field rights.
      if(entry.data.cardId!=null){
        const [source]=await db.select({card:cards,board:boards}).from(cards).innerJoin(boards,eq(boards.id,cards.boardId)).where(and(activeRows.cards,eq(cards.id,entry.data.cardId)));
        const [owner]=await db.select().from(users).where(eq(users.id,book.ownerId));
        if(source&&owner&&await canAccessBoard(asResourceViewer(owner),source.board)){
          const visible=await getVisibleFieldKeys(source.board.id);
          for(const attachment of await db.select().from(attachments).where(and(activeRows.attachments,eq(attachments.cardId,source.card.id)))){
            if(!["annex_a","annex_b"].includes(attachment.kind)||attachment.mime!=="application/pdf"||!isCardAttachmentVisible(attachment,visible))continue;
            if(entry.files.some(f=>!f.obsolete&&f.sourceAttachmentId===attachment.id)||files.some(f=>f.sourceAttachmentId===attachment.id))continue;
            const existing=state.files.find(f=>f.sourceAttachmentId===attachment.id);files.push(existing?{...existing,obsolete:false}:await copyAttachment(book.id,source.card.id,attachment,attachment.kind as "annex_a"|"annex_b"));
          }
        }
      }
      if(snapshot){
        const [protocol]=await db.select().from(meetingResultProtocols).where(eq(meetingResultProtocols.meetingId,snapshot.id)).orderBy(desc(meetingResultProtocols.id)).limit(1);
        if(protocol){const path=`cashbooks/${book.id}/protocols/${snapshot.id}/${protocol.id}/${protocol.sha256}.pdf`;let bytes:Buffer;try{bytes=await readFile(absPath(path));}catch{bytes=await readFile(absPath(protocol.path));}if(digest(bytes)!==protocol.sha256)throw new Error("Die Prüfsumme des Ergebnisprotokolls stimmt nicht überein.");await publishCopy(path,bytes,protocol.sha256);files.push({id:`protocol-${protocol.id}`,kind:"protocol",filename:sanitizeFileSegment(`${snapshot.date??"Termin-offen"}_${snapshot.title}_Ergebnisprotokoll.pdf`),path,mime:"application/pdf",sha256:protocol.sha256,sourceMeetingId:snapshot.id,sourceProtocolId:protocol.id});}
      }
      if(entry.state==="posted"&&entry.bookingDate){
        const income=entry.kind==="income";
        const key=`voucher-${digest(JSON.stringify({layout:income?INCOME_VOUCHER_LAYOUT:VOUCHER_LAYOUT,...(income?{kind:"income"}:{}),id:entry.id,data:entry.data,date:entry.bookingDate,meeting:snapshot,documents:[...entry.files,...files].filter(f=>!f.obsolete).map(f=>({id:f.id,sha256:f.sha256}))}))}`;
        const existing=state.files.find(f=>f.id===key);
        if(existing)files.push({...existing,obsolete:false});
        else {
          const [creator]=await db.select().from(users).where(eq(users.id,entry.creatorId)),[second]=entry.secondSignerId==null?[]:await db.select().from(users).where(eq(users.id,entry.secondSignerId));
          const [original]=entry.correctsId==null?[]:await db.select().from(cashbookEntries).where(eq(cashbookEntries.id,entry.correctsId));
          const doc=await ReportPdf.create(`Buchungsbeleg ${entry.bookingNumber}`);
          // Einnahmen: direkt gebucht, ohne Anweisung, Bankverbindung und Unterschriften.
          if(income)await doc.facts(`Buchungsbeleg ${entry.bookingNumber}`,`${book.name} / Einnahme`,[
            ["Art","Einnahme"],["Buchungstag",entry.bookingDate.split("-").reverse().join(".")],["Betrag",`+ ${formatCents(entry.data.amount)}`],["Einnahmetitel",entry.data.budgetTitle],["Erhalten von",entry.data.holder],["Verwendungszweck",entry.data.purpose||"-"],
            ["Buchungsstand",original?`Korrektur zu ${original.bookingNumber}. ${entry.correctionReason}`:"Originalbuchung"],["Gebucht von",creator?.name||creator?.username||"-"],["Gebucht am",formatDateTime(entry.createdAt)],["Verfahren","Direkt gebuchte Einnahme ohne Anweisung und Unterschriften"],
            ["Unterlagen",[...entry.files,...files].filter(f=>!f.obsolete&&f.kind!=="voucher").map(f=>f.filename).join("\n")||"Keine Unterlagen"],
          ],0);
          else await doc.facts(`Buchungsbeleg ${entry.bookingNumber}`,book.name,[
            ["Buchungstag",entry.bookingDate.split("-").reverse().join(".")],["Betrag",formatCents(entry.data.amount)],["Haushaltstitel",entry.data.budgetTitle],["Antrag / Geschäftsbedarf",entry.data.number],["Kontoinhaber",entry.data.holder],["IBAN",entry.data.iban.replace(/(.{4})(?=.)/g,"$1 ")],["Bank",entry.data.bank],["Verwendungszweck",entry.data.purpose||"-"],
            ["Sitzung",snapshot?`${snapshot.area} / ${snapshot.title}${snapshot.date?` / ${snapshot.date.split("-").reverse().join(".")}`:""}`:"Keine Sitzung verknüpft"],
            ["Buchungsstand",original?`Korrektur zu ${original.bookingNumber}. ${entry.correctionReason}`:"Originalbuchung"],["Angelegt von",creator?.name||creator?.username||"-"],["Angelegt am",formatDateTime(entry.createdAt)],["Anweisung erteilt",entry.authorizedAt?formatDateTime(entry.authorizedAt):"-"],["Erste Unterschrift",entry.firstSignedAt?`${creator?.name||creator?.username} / ${formatDateTime(entry.firstSignedAt)}`:entry.correctsId?"Direkte Korrekturbuchung":"Nicht hinterlegt (Altbestand / Demodaten)"],["Zweite Unterschrift",entry.secondSignedAt?`${second?.name||second?.username||"-"} / ${formatDateTime(entry.secondSignedAt)}`:entry.correctsId?"Direkte Korrekturbuchung":"Nicht hinterlegt (Altbestand / Demodaten)"],
            ["Unterlagen",[...entry.files,...files].filter(f=>!f.obsolete&&f.kind!=="voucher").map(f=>f.filename).join("\n")||"Keine Unterlagen"],
          ],0);
          // Jede Erzeugung ergibt andere Bytes: Die Prüfsumme im Pfad hält eine Wiederholung nach einem abgebrochenen Versuch möglich.
          const bytes=await doc.finish(),sha256=digest(bytes),path=`cashbooks/${book.id}/vouchers/${entry.id}/${key}-${sha256}.pdf`;await publishCopy(path,bytes,sha256);files.push({id:key,kind:"voucher",filename:`${entry.bookingNumber}_Buchungsbeleg.pdf`,path,mime:"application/pdf",sha256});
        }
      }
      await verifyCashbookFiles(files);
      const merged=[...state.files.filter(f=>!files.some(n=>n.id===f.id)).map(f=>({...f,obsolete:true})),...files];
      await db.transaction(async tx=>{
        const [liveBook]=await tx.select().from(cashbooks).where(and(activeRows.cashbooks,eq(cashbooks.id,book.id))).for("share");if(!liveBook||liveBook.closedAt)throw new Error("Kassenbuch nicht verfügbar.");
        const [liveEntry]=await tx.select().from(cashbookEntries).where(and(activeRows.cashbookEntries,eq(cashbookEntries.id,entryId))).for("share");
        const [liveJob]=await tx.select().from(cashbookDocumentJobs).where(eq(cashbookDocumentJobs.entryId,entryId)).for("update");
        const [liveState]=await tx.select().from(cashbookSupplements).where(eq(cashbookSupplements.entryId,entryId)).for("update");
        if(!liveEntry||liveEntry.cashbookId!==book.id||!liveJob||liveJob.revision!==job.revision||liveEntry.revision!==entry.revision||(liveState?.revision??-1)!==state.revision)throw new Error(REVISION_CONFLICT);
        if(JSON.stringify(merged)!==JSON.stringify(state.files)||JSON.stringify(snapshot)!==JSON.stringify(state.meeting)){
          await tx.insert(cashbookSupplements).values({entryId,meeting:snapshot,files:merged,revision:state.revision+1}).onConflictDoUpdate({target:cashbookSupplements.entryId,set:{meeting:snapshot,files:merged,revision:state.revision+1}});
          const added=files.filter(f=>!state.files.some(old=>old.id===f.id&&!old.obsolete));
          if(added.length)await tx.insert(cashbookActivity).values({cashbookId:book.id,entryId,userId:book.ownerId,type:"documents_added",detail:{comment:"Buchungsunterlagen automatisch ergänzt",files:added.map(f=>({filename:f.filename,sha256:f.sha256}))}});
          for(const file of added)if(entry.kind!=="income"&&entry.state==="posted"&&entry.bookingDate&&entry.correctsId==null)await tx.insert(cashbookSupplementArchives).values({entryId,fileId:file.id}).onConflictDoNothing();
        }
        await tx.update(cashbookDocumentJobs).set({completedRevision:job.revision,lastError:null}).where(eq(cashbookDocumentJobs.entryId,entryId));
      });
    } catch(error) {
      if ((error as Error)?.message === REVISION_CONFLICT && attempt + 1 < MAX_DOCUMENT_SYNC_ATTEMPTS) {
        continue;
      }
      const message = (error as Error)?.message === REVISION_CONFLICT
        ? "Unterlagen wurden zwischenzeitlich geändert. Die Ergänzung wird erneut versucht."
        : reportErrorMessage(error,"Unterlagen konnten nicht ergänzt werden.","cashbook-documents");
      await db.update(cashbookDocumentJobs).set({lastError:message}).where(eq(cashbookDocumentJobs.entryId,entryId));
      throw (error as Error)?.message === REVISION_CONFLICT ? new Error(message) : error;
    } finally {
      releaseDocSyncSlot();
    }
  }
}
export async function retryCashbookDocuments(){const rows=await db.select({id:cashbookDocumentJobs.entryId}).from(cashbookDocumentJobs).innerJoin(cashbookEntries,eq(cashbookEntries.id,cashbookDocumentJobs.entryId)).where(and(activeRows.cashbookEntries,sql`${cashbookDocumentJobs.completedRevision}<${cashbookDocumentJobs.revision}`)).orderBy(asc(cashbookDocumentJobs.entryId));for(const row of rows)await syncCashbookDocuments(row.id).catch(()=>{});}
export async function syncCardCashbookDocuments(cardId:number){const rows=await db.select({id:cashbookEntries.id}).from(cashbookEntries).where(and(activeRows.cashbookEntries,sql`${cashbookEntries.data}->>'cardId'=${String(cardId)}`));for(const row of rows)await syncCashbookDocuments(row.id).catch(()=>{});}
