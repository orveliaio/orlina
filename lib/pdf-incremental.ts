// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { createHash } from "node:crypto";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRawStream } from "pdf-lib";

/**
 * Fingerabdruck eines indirekten PDF-Objekts ohne `value.toString()`, weil pdf-lib für
 * große Binärströme (PDFRawStream) sonst O(n) zeichenweise Strings konkateniert.
 */
function hashPdfObject(value: PDFObject): string {
  const h = createHash("sha256");
  if (value instanceof PDFRawStream) {
    const dictBytes = Buffer.alloc(value.dict.sizeInBytes());
    value.dict.copyBytesInto(dictBytes, 0);
    h.update("S:").update(dictBytes).update("\0").update(value.getContents());
    return h.digest("hex");
  }
  const bytes = Buffer.alloc(value.sizeInBytes());
  value.copyBytesInto(bytes, 0);
  return h.update("O:").update(bytes).digest("hex");
}

/** pdf-lib kann passwortgeschützte PDFs nicht entschlüsseln; Speichern machte sie unlesbar. */
export class EncryptedPdfError extends Error {
  constructor() { super("Passwortgeschützte PDFs können nicht bearbeitet oder signiert werden. Bitte die Datei zuerst ohne Passwortschutz speichern."); }
}

export function documentHasSignatures(doc: PDFDocument): boolean {
  return doc.context.enumerateIndirectObjects().some(([, value]) => value instanceof PDFDict
    && (value.get(PDFName.of("Type")) === PDFName.of("Sig") || value.has(PDFName.of("ByteRange")))
    && value.has(PDFName.of("Contents")));
}

/** Ein zertifiziertes PDF erlaubt nur die von der ausstellenden Stelle festgelegten Änderungen. */
export class CertifiedPdfError extends Error {
  constructor(message: string) { super(message); this.name = "CertifiedPdfError"; }
}

/**
 * Zertifizierungsstufe (DocMDP) eines PDFs: 1 = keine Änderungen, 2 = Formulare ausfüllen und signieren,
 * 3 = zusätzlich Anmerkungen; null = nicht zertifiziert. Ohne Angabe gilt nach ISO 32000-1 §12.8.2.2 Stufe 2.
 */
export function certificationLevel(doc: PDFDocument): 1 | 2 | 3 | null {
  try {
    const signature = doc.catalog.lookupMaybe(PDFName.of("Perms"), PDFDict)?.lookupMaybe(PDFName.of("DocMDP"), PDFDict);
    if (!signature) return null;
    const references = signature.lookupMaybe(PDFName.of("Reference"), PDFArray);
    for (let i = 0; i < Math.min(references?.size() ?? 0, 16); i++) {
      const reference = references!.lookupMaybe(i, PDFDict);
      if (reference?.lookupMaybe(PDFName.of("TransformMethod"), PDFName) !== PDFName.of("DocMDP")) continue;
      const level = reference.lookupMaybe(PDFName.of("TransformParams"), PDFDict)?.lookupMaybe(PDFName.of("P"), PDFNumber)?.asNumber();
      return level === 1 || level === 3 ? level : 2;
    }
    return 2;
  } catch {
    // Ein beschädigter Eintrag: vorsichtshalber wie die strengste Stufe behandeln.
    return 1;
  }
}

/**
 * Weist Änderungen ab, die die Zertifizierung eines fremden PDFs ungültig machten. Freitext legt neue
 * Formularfelder an; das erlaubt keine Stufe.
 */
export async function assertCertificationAllows(pdf: Buffer, change: { text: boolean; fields: boolean; signature: boolean }): Promise<void> {
  // Ohne Signatur gibt es keine Zertifizierung; deren /ByteRange steht immer unkomprimiert in der Datei.
  if (!pdf.includes("/ByteRange")) return;
  const level = certificationLevel(await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false }));
  if (level === null) return;
  if (level === 1) throw new CertifiedPdfError("Dieses PDF ist zertifiziert und erlaubt keine Änderungen. Es lässt sich weder bearbeiten noch zusätzlich signieren.");
  if (change.text) throw new CertifiedPdfError("Dieses PDF ist zertifiziert. Freitext ist darin nicht erlaubt; vorhandene Formularfelder lassen sich ausfüllen und das Dokument signieren.");
}

/** Append changed objects without rewriting bytes covered by existing signatures. */
export async function appendPdfRevision(pdf: Buffer, mutate: (doc: PDFDocument) => Promise<void>): Promise<Buffer> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw new EncryptedPdfError();
  const before = new Map(doc.context.enumerateIndirectObjects().map(([ref, value]) => [ref.toString(), hashPdfObject(value)]));
  const signedObjects = new Set(doc.context.enumerateIndirectObjects().filter(([, value]) =>
    value instanceof PDFDict && value.has(PDFName.of("ByteRange")) && value.has(PDFName.of("Contents"))).map(([ref]) => ref.toString()));
  const previous = [...pdf.toString("latin1").matchAll(/startxref\s+(\d+)\s+%%EOF/g)].at(-1);
  if (!previous) throw new Error("Die PDF-Querverweistabelle ist nicht lesbar.");
  const prevOffset = Number(previous[1]);
  let probe = prevOffset;
  while (probe < pdf.length && (pdf[probe] === 0x20 || pdf[probe] === 0x09 || pdf[probe] === 0x0a || pdf[probe] === 0x0d)) probe++;
  const prevIsClassicXref = pdf.subarray(probe, probe + 4).toString("latin1") === "xref";
  // ISO 32000-1 §7.5.5 / §7.5.8.2: pdf-lib entfernt beim Laden /Type /ObjStm und /Type /XRef,
  // sodass largestObjectNumber unter das bisherige /Size - 1 sinken kann. Vorheriges /Size
  // bewahren, damit neue Objekte und ein XRef-Stream keine bestehenden Objektnummern überschreiben.
  const prevTail = pdf.subarray(prevOffset).toString("latin1");
  const prevDictRegion = prevIsClassicXref
    ? prevTail.slice(Math.max(0, prevTail.indexOf("trailer")))
    : prevTail.slice(0, prevTail.includes("stream") ? prevTail.indexOf("stream") : prevTail.length);
  const prevSizeMatch = /\/Size\s+(\d+)/.exec(prevDictRegion);
  const prevSize = prevSizeMatch ? Number(prevSizeMatch[1]) : 0;
  if (prevSize > 0 && doc.context.largestObjectNumber < prevSize - 1) {
    doc.context.largestObjectNumber = prevSize - 1;
  }
  await mutate(doc);
  await doc.flush();
  const chunks: Buffer[]=[pdf,Buffer.from("\n")];let offset=pdf.length+1;
  const xref:{number:number;generation:number;offset:number}[]=[];
  for (const [ref,value] of doc.context.enumerateIndirectObjects()) {
    if(before.get(ref.toString())===hashPdfObject(value))continue;
    if(signedObjects.has(ref.toString()))throw new Error("Vorhandene Signaturen dürfen nicht neu geschrieben werden.");
    const prefix=Buffer.from(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
    const data=Buffer.alloc(value.sizeInBytes());value.copyBytesInto(data,0);
    const suffix=Buffer.from("\nendobj\n");xref.push({number:ref.objectNumber,generation:ref.generationNumber,offset});chunks.push(prefix,data,suffix);offset+=prefix.length+data.length+suffix.length;
  }
  if(!xref.length)return pdf;
  const start=offset;
  // ISO 32000-1 §7.5.8.4: Zeigt /Prev auf einen PDF-1.5-Cross-Reference-Stream statt
  // einer klassischen xref-Tabelle, muss auch das inkrementelle Update einen /Type /XRef-Stream schreiben.
  const info=doc.context.trailerInfo;
  const sorted=xref.sort((a,b)=>a.number-b.number);
  const nextSize=Math.max(prevSize,doc.context.largestObjectNumber+1);
  if(prevIsClassicXref){
    let table="xref\n";
    for(const ref of sorted)table+=`${ref.number} 1\n${String(ref.offset).padStart(10,"0")} ${String(ref.generation).padStart(5,"0")} n \n`;
    table+=`trailer\n<< /Size ${nextSize} /Root ${info.Root} /Prev ${previous[1]}${info.Info?` /Info ${info.Info}`:""}${info.ID?` /ID ${info.ID}`:""} >>\nstartxref\n${start}\n%%EOF\n`;
    chunks.push(Buffer.from(table,"latin1"));
  }else{
    const xrefObjNum=nextSize;
    const entries=[...sorted,{number:xrefObjNum,generation:0,offset:start}];
    const indexPairs=entries.map(e=>`${e.number} 1`).join(" ");
    const streamData=Buffer.alloc(entries.length*11);
    entries.forEach((entry,i)=>{
      const base=i*11;
      streamData[base]=1; // Typ 1: normales indirektes Objekt
      streamData.writeBigUInt64BE(BigInt(entry.offset),base+1);
      streamData.writeUInt16BE(entry.generation,base+9);
    });
    const header=`${xrefObjNum} 0 obj\n<< /Type /XRef /Size ${xrefObjNum+1} /W [1 8 2] /Index [${indexPairs}] /Root ${info.Root} /Prev ${previous[1]}${info.Info?` /Info ${info.Info}`:""}${info.ID?` /ID ${info.ID}`:""} /Length ${streamData.length} >>\nstream\n`;
    const footer=`\nendstream\nendobj\nstartxref\n${start}\n%%EOF\n`;
    chunks.push(Buffer.from(header,"latin1"),streamData,Buffer.from(footer,"latin1"));
  }
  return Buffer.concat(chunks);
}
