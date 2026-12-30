// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { PDFDict, PDFDocument, PDFHexString, PDFName, StandardFonts, rgb, type PDFFont, type PDFPage, type PDFRef } from "pdf-lib";
import { tablesToPdf, type Table } from "@/lib/export";
import { formatDateTime } from "@/lib/dates";
import { contentDisposition } from "@/lib/attachments";
import { pdfRgb } from "@/lib/pdf-render/document";
import { assertPdfWithinLimits } from "@/lib/pdf-guard";

// App-Tokens wie im Chromium-Weg (lib/pdf-render/document.ts).
const ink = rgb(...pdfRgb("ink")), secondary = rgb(...pdfRgb("secondary")), muted = rgb(...pdfRgb("muted")), brand = rgb(...pdfRgb("brand")), danger = rgb(...pdfRgb("danger"));
const sunken = rgb(...pdfRgb("sunken")), hairline = rgb(...pdfRgb("hairline")), rule = rgb(...pdfRgb("rule"));
/** Abgerundetes Rechteck (App: rounded-xl ≈ 6 pt); y ist die Oberkante. */
function roundedRect(page: PDFPage, x: number, top: number, width: number, height: number, radius: number, options: { color?: ReturnType<typeof rgb>; borderColor?: ReturnType<typeof rgb>; borderWidth?: number }) {
  if (width <= 0 || height <= 0) return;
  const r = Math.min(radius, width / 2, height / 2), w = width, h = height;
  page.drawSvgPath(`M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`, { x, y: top, ...options });
}
export const safeText = (value: string) => value.replace(/[\r\n\t]/g," ").replace(/[–—]/g,"-").replace(/[„“”]/g,'"').replace(/[’‘]/g,"'").replace(/[^\x20-\x7e\xa0-\xff€]/g,"?");
export function wrapText(value: string, font: PDFFont, size: number, width: number) {
  const lines: string[] = []; let line = "";
  for (const word of safeText(value).split(/\s+/)) {
    if (line && font.widthOfTextAtSize(`${line} ${word}`, size) <= width) { line += ` ${word}`; continue; }
    if (line) lines.push(line); line = "";
    for (const char of word) { if (line && font.widthOfTextAtSize(line+char,size)>width) { lines.push(line); line=""; } line += char; }
  }
  if (line) lines.push(line); return lines.length ? lines : ["-"];
}
const MAX_FOREIGN_PDF_PAGES = 2_500;
const MAX_FLATTEN_WIDGETS = 2_000;

/** Fremdes PDF als einfügbare Kopie mit eingefrorenen Formularfeldern; null, wenn es beschädigt, geschützt oder zu umfangreich ist. */
export async function openForeignPdf(bytes: Uint8Array): Promise<PDFDocument | null> {
  try {
    await assertPdfWithinLimits(bytes);
    const source = await PDFDocument.load(bytes);
    const pageCount = source.getPageCount();
    if (!pageCount || pageCount > MAX_FOREIGN_PDF_PAGES) return null;
    // Flatten interactive fields on the in-memory export copy, preserving their appearance.
    const form = source.getForm();
    const fields = form.getFields();
    if (fields.length) {
      let widgetCount = 0;
      for (const field of fields) {
        widgetCount += field.acroField.getWidgets().length;
        if (widgetCount > MAX_FLATTEN_WIDGETS) return null;
      }
      if (fields.length > MAX_FLATTEN_WIDGETS) return null;
      // pdf-lib `getObjectRef` scannt `indirectObjects` linear pro Aufruf (O(W*N));
      // einmalig indexieren und fehlende `/P`-Seitenreferenzen in O(P+A) ergänzen.
      const refByObj = new Map<unknown, PDFRef>();
      for (const [ref, obj] of source.context.enumerateIndirectObjects()) refByObj.set(obj, ref);
      const origRegister = source.context.register.bind(source.context);
      const origAssign = source.context.assign.bind(source.context);
      source.context.register = (obj) => { const ref = origRegister(obj); refByObj.set(obj, ref); return ref; };
      source.context.assign = (ref, obj) => { origAssign(ref, obj); refByObj.set(obj, ref); };
      source.context.getObjectRef = (obj) => refByObj.get(obj);
      const pageByWidget = new Map<PDFDict, PDFRef>();
      for (const page of source.getPages()) {
        const annots = page.node.Annots();
        for (let i = 0; i < (annots?.size() ?? 0); i++) {
          const dict = annots!.lookupMaybe(i, PDFDict);
          if (dict && dict.get(PDFName.of("Subtype")) === PDFName.of("Widget")) pageByWidget.set(dict, page.ref);
        }
      }
      for (const field of fields) {
        for (const widget of field.acroField.getWidgets()) {
          if (!widget.P()) {
            const pageRef = pageByWidget.get(widget.dict);
            if (pageRef) widget.dict.set(PDFName.of("P"), pageRef);
          }
        }
      }
      form.flatten({ updateFieldAppearances: false });
    }
    // Manche Schäden fallen erst beim Kopieren der Seiten auf; der Report soll dann eine Hinweisseite erhalten.
    await (await PDFDocument.create()).copyPages(source, source.getPageIndices());
    return source;
  } catch {
    return null;
  }
}
/** Ersatzseite für eine Datei, die sich nicht einfügen lässt: Der übrige Report bleibt vollständig. */
export const unreadableFacts = (title: string) => ({ title: `Nicht eingefügt: ${title}`, subtitle: "Diese Datei fehlt im Report", facts: [["Hinweis", "Die Datei ist beschädigt, geschützt oder zu umfangreich und konnte nicht eingefügt werden. Bitte lade sie in Orlina einzeln herunter."]] as [string, string][] });
type Bookmark = { title: string; page: number; level: number };
// Gemeinsame Ausweich-Geometrie: 18 mm Rand, Titel 20 pt (Deckblatt 28 pt, Abschnittsdeckblatt 22 pt wie im Chromium-Weg).
const W = 595.28, M = 51, R = W - M, INNER = R - M;
/** Server-local composition. Original files and signed byte streams are never modified. */
export class LegacyReportPdf {
  private constructor(readonly doc: PDFDocument, readonly font: PDFFont, readonly bold: PDFFont) {}
  private marks: Bookmark[] = [];
  private generated = new Set<PDFPage>();
  private importedBytes = 0;
  private covers = 0;
  static async create(title: string) { const doc=await PDFDocument.create(); doc.setTitle(title); doc.setAuthor("Orlina"); doc.setCreator("Orlina"); doc.setProducer("Orlina"); doc.setLanguage("de-DE"); doc.setSubject("Finanzen und Sitzungsunterlagen"); return new LegacyReportPdf(doc,await doc.embedFont(StandardFonts.Helvetica),await doc.embedFont(StandardFonts.HelveticaBold)); }
  bookmark(title: string, level=0) { this.marks.push({title,level,page:this.doc.getPageCount()}); }
  private page(label: string) { const p=this.doc.addPage([595.28,841.89]); this.generated.add(p); p.drawText("Orlina",{x:M,y:790,size:10,font:this.bold,color:ink}); const text=safeText(label.toUpperCase()); p.drawText(text,{x:R-this.font.widthOfTextAtSize(text,7.5),y:790,size:7.5,font:this.font,color:muted}); p.drawLine({start:{x:M,y:780},end:{x:R,y:780},thickness:.5,color:rule}); return p; }
  cover(title: string, subtitle: string, lines: string[]=[], level=0) {
    this.bookmark(title,level); let p=this.page("REPORT / DOKUMENTATION"), y=650;
    const titleSize=this.covers++===0?28:22;
    for(const line of wrapText(title,this.bold,titleSize,INNER)){p.drawText(line,{x:M,y,size:titleSize,font:this.bold,color:ink}); y-=titleSize+6;}
    y-=12;
    for(const line of wrapText(subtitle,this.font,13,INNER)){p.drawText(line,{x:M,y,size:13,font:this.font,color:secondary}); y-=20;}
    y-=28;
    for(const text of lines){const heading=text==="Inhaltsübersicht",font=heading?this.bold:this.font,size=heading?9:11;for(const line of wrapText(text,font,size,INNER-30)){if(y<100){p=this.page(title);y=710;}p.drawText(line,{x:M+10,y,size,font,color:heading?secondary:ink}); y-=18;}}
  }
  async facts(title: string, subtitle: string, facts: [string,string][], level=1) {
    this.bookmark(title,level); let p=this.page("BELEG / ÜBERSICHT"), y=718;
    for(const line of wrapText(title,this.bold,20,INNER)){p.drawText(line,{x:M,y,size:20,font:this.bold,color:ink});y-=26;}
    for(const line of wrapText(subtitle,this.font,10,INNER)){p.drawText(line,{x:M,y,size:10,font:this.font,color:secondary});y-=15;}
    y-=14;
    // Eine Karte mit Haarlinien zwischen den Zeilen (wie der Chromium-Beleg), keine Einzelkästen je Angabe.
    const labelX=M+12, valueX=M+152, valueWidth=R-12-valueX, lead=14;
    let cardTop=y;
    const close=()=>{ if(y<cardTop) roundedRect(p,M,cardTop,INNER,cardTop-y,6,{borderColor:hairline,borderWidth:.5}); };
    for(const [label,value] of facts){
      const lines=wrapText(value||"-",this.font,10,valueWidth);let offset=0;
      while(offset<lines.length){
        const take=Math.min(lines.length-offset,Math.floor((y-72-13)/lead)), labelLines=wrapText(label+(offset?" (Forts.)":""),this.font,8.5,128);
        const h=take<1?0:Math.max(take*lead,labelLines.length*11)+13;
        if(take<1||y-h<72){close();p=this.page(title);y=715;cardTop=y;continue;}
        if(y<cardTop)p.drawLine({start:{x:labelX,y},end:{x:R-12,y},thickness:.5,color:hairline});
        labelLines.forEach((s,i)=>p.drawText(s,{x:labelX,y:y-15-i*11,size:8.5,font:this.font,color:muted}));
        lines.slice(offset,offset+take).forEach((s,i)=>p.drawText(s,{x:valueX,y:y-15-i*lead,size:10,font:this.font,color:ink}));
        y-=h;offset+=take;
      }
    }
    close();
  }
  async table(table: Table) { await this.append(await tablesToPdf(table.title,[table]),null); }
  async append(bytes: Uint8Array, title: string|null, level=2) {
    this.importedBytes+=bytes.length;
    if(this.importedBytes>300*1024*1024)throw new Error("Die Unterlagen überschreiten 300 MB. Bitte einen kleineren Zeitraum auswählen.");
    const source=title==null?await PDFDocument.load(bytes):await openForeignPdf(bytes);
    if(!source){const notice=unreadableFacts(title!);return this.facts(notice.title,notice.subtitle,notice.facts,level);}
    if(this.doc.getPageCount()+source.getPageCount()>2500)throw new Error("Der Report überschreitet 2.500 Seiten. Bitte einen kleineren Zeitraum auswählen.");
    if(title)this.bookmark(title,level);
    for(const page of await this.doc.copyPages(source,source.getPageIndices()))this.doc.addPage(page);
  }
  async image(bytes: Uint8Array, mime: string, title: string) {
    this.importedBytes += bytes.length;
    if (this.importedBytes > 300 * 1024 * 1024) throw new Error("Die Unterlagen überschreiten 300 MB. Bitte einen kleineren Zeitraum auswählen.");
    try {
      const image = mime === "image/png" ? await this.doc.embedPng(bytes) : await this.doc.embedJpg(bytes);
      this.bookmark(title, 2);
      const p = this.page(title);
      const scale = Math.min(INNER / image.width, 650 / image.height);
      const box = { x: (595 - image.width * scale) / 2, y: 100 + (650 - image.height * scale) / 2, width: image.width * scale, height: image.height * scale };
      p.drawImage(image, box);
      p.drawRectangle({ ...box, borderColor: hairline, borderWidth: .5 });
    } catch {
      const notice = unreadableFacts(title);
      await this.facts(notice.title, notice.subtitle, notice.facts, 2);
    }
  }
  chart(title:string, subtitle:string, rows:{label:string;value:number;display:string}[], marker?:number) {
    if(!rows.length)return;
    this.bookmark(title,1);
    const max=Math.max(1,marker??0,...rows.map(r=>r.value));
    for(let offset=0;offset<rows.length;offset+=11){const p=this.page("ANALYSE / DIAGRAMM");let y=715;
      for(const line of wrapText(title,this.bold,20,INNER)){p.drawText(line,{x:M,y,size:20,font:this.bold,color:ink});y-=26;}
      for(const line of wrapText(subtitle,this.font,10,INNER)){p.drawText(line,{x:M,y,size:10,font:this.font,color:secondary});y-=15;}y-=22;
      for(const row of rows.slice(offset,offset+11)){
        const over=marker!=null&&row.value>marker,labelLines=wrapText(row.label,this.bold,10,INNER-156).slice(0,2);labelLines.forEach((line,i)=>p.drawText(line,{x:M,y:y-i*12,size:10,font:this.bold,color:ink}));const display=safeText(row.display),valueFont=over?this.bold:this.font;p.drawText(display,{x:R-valueFont.widthOfTextAtSize(display,10),y,size:10,font:valueFont,color:over?danger:ink});y-=labelLines.length*12+7;
        roundedRect(p,M,y+1,INNER,8,4,{color:sunken});roundedRect(p,M,y+1,INNER*Math.max(0,row.value)/max,8,4,{color:over?danger:brand});
        if(marker!=null)p.drawLine({start:{x:M+INNER*marker/max,y:y-11},end:{x:M+INNER*marker/max,y:y+4},thickness:.75,color:ink,dashArray:[2,1.5]});y-=28;
      }
    }
  }
  async finish() {
    if(!this.doc.getPageCount())this.cover("Keine Einträge","Für diese Auswahl sind keine Unterlagen vorhanden.");
    const pages=this.doc.getPages(), total=pages.length;
    pages.forEach((p,i)=>{if(!this.generated.has(p))return; const w=p.getWidth();p.drawLine({start:{x:M,y:48},end:{x:w-M,y:48},color:rule,thickness:.5});p.drawText(`Orlina | ${formatDateTime(new Date())}`,{x:M,y:30,size:8,font:this.font,color:muted});const pageText=`Seite ${i+1} von ${total}`;p.drawText(pageText,{x:w-M-this.font.widthOfTextAtSize(pageText,8),y:30,size:8,font:this.font,color:muted});});
    const ctx=this.doc.context, root=ctx.register(ctx.obj({Type:"Outlines"}));
    type Node={ref:PDFRef;mark?:Bookmark;children:Node[]};const tree:Node={ref:root,children:[]}, stack:Node[]=[tree];
    for(const mark of this.marks.filter(m=>m.page<total)){while(stack.length>1&&(stack[stack.length-1].mark?.level??-1)>=mark.level)stack.pop();const node:Node={ref:ctx.nextRef(),mark,children:[]};stack[stack.length-1].children.push(node);stack.push(node);}
    const write=(parent:Node)=>{parent.children.forEach((node,i)=>{const dict=ctx.obj({Title:PDFHexString.fromText(node.mark!.title),Parent:parent.ref,Dest:[pages[node.mark!.page].ref,"Fit"],...(i?{Prev:parent.children[i-1].ref}:{}),...(i+1<parent.children.length?{Next:parent.children[i+1].ref}:{}),...(node.children.length?{First:node.children[0].ref,Last:node.children.at(-1)!.ref,Count:-node.children.length}:{})});ctx.assign(node.ref,dict);write(node);});};
    write(tree);if(tree.children.length){ctx.assign(root,ctx.obj({Type:"Outlines",First:tree.children[0].ref,Last:tree.children.at(-1)!.ref,Count:tree.children.length}));this.doc.catalog.set(PDFName.of("Outlines"),root);this.doc.catalog.set(PDFName.of("PageMode"),PDFName.of("UseOutlines"));}
    return Buffer.from(await this.doc.save());
  }
}
export function pdfResponse(bytes: Uint8Array, filename:string) { return new Response(new Uint8Array(bytes),{headers:{"Content-Type":"application/pdf","Content-Disposition":contentDisposition(filename,"attachment"),"Cache-Control":"private, no-store","Vary":"Cookie","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"}}); }
