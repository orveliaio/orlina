// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { zip, unzipOffice } from "@/lib/zip";
import { agendaSections, agendaSectionLabels, type AgendaSettings, type AgendaSection } from "./agenda";
import { wordStyleRoles, type MeetingWordConfiguration, type WordStyleMapping, type WordTemplateInfo } from "./word-template-types";

const WORD_NS="http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL_NS="http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MC_NS="http://schemas.openxmlformats.org/markup-compatibility/2006";
const DOCX_TYPE="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const DOTX_TYPE="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml";
const MAX_WORD_INT32=2_147_483_647;
type WordCtx="root"|"document"|"footnotes"|"endnotes"|"comments"|"glossary"|"docParts"|"docPart"|"block"|"table"|"row"|"inline"|"run"|"sdt:block"|"sdt:table"|"sdt:row"|"sdt:inline"|"graphics"|"none";
const STORY_CONTAINERS=new Set(["drawing","pict"]);
const INLINE_WRAPPERS=new Set(["hyperlink","fldSimple","smartTag","bdo","dir","ins","moveTo","customXml"]);
const SECURITY_ELEMENTS=new Set(["fldSimple","fldChar","Relationship","Override","Default","Types"]);
const SECURITY_ATTRS=new Set(["instr","fldCharType","Type","Target","TargetMode","PartName","ContentType","Extension","Ignorable"]);
const mediaType=(contentType:string)=>contentType.split(";",1)[0].trim().toLowerCase();
function nextWordCtx(ctx:WordCtx,name:string):{ctx:WordCtx;isolatedStory?:boolean}{
  switch(ctx){
    case "root":
      if(name==="document")return {ctx:"document"};
      if(name==="hdr"||name==="ftr")return {ctx:"block"};
      if(name==="footnotes")return {ctx:"footnotes"};
      if(name==="endnotes")return {ctx:"endnotes"};
      if(name==="comments")return {ctx:"comments"};
      if(name==="glossaryDocument")return {ctx:"glossary"};
      return {ctx:"none"};
    case "document":
      return name==="body"?{ctx:"block"}:{ctx:"none"};
    case "footnotes":
      return name==="footnote"?{ctx:"block",isolatedStory:true}:{ctx:"none"};
    case "endnotes":
      return name==="endnote"?{ctx:"block",isolatedStory:true}:{ctx:"none"};
    case "comments":
      return name==="comment"?{ctx:"block",isolatedStory:true}:{ctx:"none"};
    case "glossary":
      return name==="docParts"?{ctx:"docParts"}:{ctx:"none"};
    case "docParts":
      return name==="docPart"?{ctx:"docPart"}:{ctx:"none"};
    case "docPart":
      return name==="docPartBody"?{ctx:"block",isolatedStory:true}:{ctx:"none"};
    case "block":
      if(name==="p")return {ctx:"inline"};
      if(name==="tbl")return {ctx:"table"};
      if(name==="sdt")return {ctx:"sdt:block"};
      if(name==="customXml")return {ctx:"block"};
      return {ctx:"none"};
    case "table":
      if(name==="tr")return {ctx:"row"};
      if(name==="sdt")return {ctx:"sdt:table"};
      if(name==="customXml")return {ctx:"table"};
      return {ctx:"none"};
    case "row":
      if(name==="tc")return {ctx:"block"};
      if(name==="sdt")return {ctx:"sdt:row"};
      if(name==="customXml")return {ctx:"row"};
      return {ctx:"none"};
    case "sdt:block":
      return name==="sdtContent"?{ctx:"block"}:{ctx:"none"};
    case "sdt:table":
      return name==="sdtContent"?{ctx:"table"}:{ctx:"none"};
    case "sdt:row":
      return name==="sdtContent"?{ctx:"row"}:{ctx:"none"};
    case "sdt:inline":
      return name==="sdtContent"?{ctx:"inline"}:{ctx:"none"};
    case "inline":
      if(name==="r")return {ctx:"run"};
      if(name==="sdt")return {ctx:"sdt:inline"};
      if(INLINE_WRAPPERS.has(name))return {ctx:"inline"};
      return {ctx:"none"};
    case "run":
      if(STORY_CONTAINERS.has(name))return {ctx:"graphics"};
      return {ctx:"none"};
    case "graphics":
      if(STORY_CONTAINERS.has(name))return {ctx:"graphics"};
      return {ctx:"none"};
    default:
      return {ctx:"none"};
  }
}
const MAX_BLOCKS=10_000;
/** Gesamter XML-Umfang einer Vorlage. Alles hier läuft im Serverprozess; echte Vorlagen liegen weit darunter. */
const MAX_XML_LENGTH=8*1024*1024;
const MAX_PLACEHOLDERS=1_000;
const meta=XMLParser.getMetaDataSymbol() as symbol;
type Node=Record<string,unknown>;
type Part={xml:string;nodes:Node[];positions:number[]};
type Patch={start:number;end:number;text:string};
const XML_ENTITIES:Record<string,string>={amp:"&",lt:"<",gt:">",quot:'"',apos:"'"};
/** Genau ein Durchlauf für die fünf XML-1.0-Standardentitäten sowie numerische Zeichenreferenzen (`&#68;`, `&#x44;`). */
function decodeXmlEntities(value:string):string{
  if(!value.includes("&"))return value;
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g,(match,hex,dec,name)=>{
    if(name)return Object.hasOwn(XML_ENTITIES,name)?XML_ENTITIES[name]:match;
    const code=parseInt(hex??dec,hex?16:10);
    return Number.isFinite(code)&&code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):"";
  });
}
const local=(name:string)=>name.replace(/^.*:/,"");
const prefix=(name:string)=>{const idx=name.indexOf(":");return idx>0?name.slice(0,idx):"";};
const tag=(node:Node)=>Object.keys(node).find(key=>key!==":@"&&!key.startsWith("#"))??"";
const children=(node:Node):Node[]=>Array.isArray(node[tag(node)])?node[tag(node)] as Node[]:[];
const find=(node:Node,name:string)=>children(node).find(child=>local(tag(child))===name);
const attr=(node:Node|undefined,name:string):string=>{
  const raw=node?.[":@"] as Record<string,unknown>|undefined;
  if(!raw)return "";
  for(const key in raw){
    const k=key.startsWith("@_")?key.slice(2):key;
    if(k==="xmlns"||k.startsWith("xmlns:"))continue;
    if(local(k)===name)return decodeXmlEntities(String(raw[key]??""));
  }
  return "";
};
const rawText=(node:Node):string=>children(node).map(child=>
  Array.isArray(child["#cdata"])
    ?(child["#cdata"] as Node[]).map(part=>String(part["#text"]??"")).join("")
    :decodeXmlEntities(String(child["#text"]??""))
).join("");
function hasDuplicateLocalAttr(node:Node):boolean{
  const raw=node[":@"] as Record<string,unknown>|undefined;
  if(!raw)return false;
  let first="",seen:Set<string>|null=null;
  for(const key in raw){
    const k=key.startsWith("@_")?key.slice(2):key;
    if(k==="xmlns"||k.startsWith("xmlns:"))continue;
    const loc=local(k);
    if(!first)first=loc;
    else if(seen){if(seen.has(loc))return true;seen.add(loc);}
    else if(loc===first)return true;
    else seen=new Set([first,loc]);
  }
  return false;
}
function inspectAttrs(node:Node,parentNs:Map<string,string>,parentIgnorable:Set<string>,strictAllDupes:boolean){
  const raw=node[":@"] as Record<string,unknown>|undefined;
  if(!raw)return {ns:parentNs,ignorable:parentIgnorable,duplicate:false};
  let ns=parentNs,ignorable=parentIgnorable,first="",seen:Set<string>|null=null;
  let ignorableKey="",ignorableVal="";
  for(const key in raw){
    const k=key.startsWith("@_")?key.slice(2):key;
    if(k==="xmlns"){if(ns===parentNs)ns=new Map(parentNs);ns.set("",decodeXmlEntities(String(raw[key]??"")));continue;}
    if(k.startsWith("xmlns:")){if(ns===parentNs)ns=new Map(parentNs);ns.set(k.slice(6),decodeXmlEntities(String(raw[key]??"")));continue;}
    const loc=local(k);
    if(strictAllDupes||SECURITY_ATTRS.has(loc)){
      if(!first)first=loc;
      else if(seen){if(seen.has(loc))return {ns,ignorable,duplicate:true};seen.add(loc);}
      else if(loc===first)return {ns,ignorable,duplicate:true};
      else seen=new Set([first,loc]);
    }
    if(loc==="Ignorable"){ignorableKey=k;ignorableVal=decodeXmlEntities(String(raw[key]??""));}
  }
  if(ignorableKey){
    const p=prefix(ignorableKey);
    if(!p||ns.get(p)===MC_NS){
      const extra=ignorableVal.trim().split(/\s+/).filter(Boolean);
      if(extra.length)ignorable=new Set([...parentIgnorable,...extra]);
    }
  }
  return {ns,ignorable,duplicate:false};
}
function attrWithNs(node:Node,name:string,ns:Map<string,string>):{value:string;ns:string;prefixed:boolean}|undefined{
  const raw=node[":@"] as Record<string,unknown>|undefined;
  if(!raw)return undefined;
  for(const key in raw){
    const k=key.startsWith("@_")?key.slice(2):key;
    if(k==="xmlns"||k.startsWith("xmlns:")||local(k)!==name)continue;
    const p=prefix(k);
    return {value:decodeXmlEntities(String(raw[key]??"")),ns:p?ns.get(p)??"":"",prefixed:p!==""};
  }
  return undefined;
}
function descendants(node:Node,name:string):Node[]{return children(node).flatMap(child=>[...(local(tag(child))===name?[child]:[]),...descendants(child,name)]);}
const text=(node:Node):string=>local(tag(node))==="t"?rawText(node):descendants(node,"t").map(text).join("");
export const wordXmlEscape=(value:string)=>value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");
/** Probe once: does the installed parser report offsets relative to CRLF-normalized text? */
const PARSER_NORMALIZES_CRLF=(()=>{
  const probe=new XMLParser({preserveOrder:true,captureMetaData:true,trimValues:false}).parse("<a>\r\n<b/></a>") as Node[];
  const inner=children(probe[0]).find(node=>tag(node)==="b") as unknown as Record<symbol,{startIndex:number}>|undefined;
  return inner?.[meta]?.startIndex===4;
})();
function parse(xml:string):Part{
  if(xml.length>MAX_XML_LENGTH||/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)throw new Error("Ungültige Word-XML-Struktur.");
  // Older parser versions report offsets in CRLF-normalized text; newer ones in the source.
  // Translate only when needed so element splices always hit the unmodified source.
  const positions:number[]=[];
  if(PARSER_NORMALIZES_CRLF){let normalized=0;for(let i=0;i<xml.length;i++){positions[normalized++]=i;if(xml[i]==="\r"&&xml[i+1]==="\n")i++;}positions[normalized]=xml.length;}
  else for(let i=0;i<=xml.length;i++)positions[i]=i;
  const nodes=new XMLParser({preserveOrder:true,ignoreAttributes:false,parseTagValue:false,parseAttributeValue:false,trimValues:false,captureMetaData:true,processEntities:false,cdataPropName:"#cdata",maxNestedTags:100}).parse(xml) as Node[];
  return {xml,nodes,positions};
}
function bounds(part:Part,node:Node){const data=(node as unknown as Record<symbol,{startIndex:number;endIndex:number}>)[meta];if(!data)throw new Error("Word-Element nicht lesbar.");return {start:part.positions[data.startIndex],end:part.positions[data.endIndex]};}
function raw(part:Part,node:Node){const {start,end}=bounds(part,node);return part.xml.slice(start,end);}
/** Findet das schließende `>` eines Start-Tags anführungszeichensicher (ignoriert `>` in Attributwerten). */
function openTagEnd(xml:string,start:number):number{
  let quote="";
  for(let i=start;i<xml.length;i++){
    const ch=xml[i];
    if(quote){if(ch===quote)quote="";}
    else if(ch==='"'||ch==="'")quote=ch;
    else if(ch===">")return i;
  }
  throw new Error("Ungültige Word-XML-Struktur.");
}
function filledText(part:Part,node:Node,value:string){
  const original=raw(part,node),escaped=wordXmlEscape(value),gt=openTagEnd(original,0);
  if(original[gt-1]==="/")return original.slice(0,gt-1)+`>${escaped}</${tag(node)}>`;
  const closeStart=original.lastIndexOf("</");
  if(closeStart<=gt)throw new Error("Ungültige Word-XML-Struktur.");
  return original.slice(0,gt+1)+escaped+original.slice(closeStart);
}
function patch(part:Part,patches:Patch[]):string{
  const pieces:string[]=[];let last=part.xml.length;
  for(const change of patches.sort((a,b)=>b.start-a.start)){if(change.end>last||change.start>change.end)throw new Error("Überlappende Word-Ersetzungsbereiche.");pieces.push(part.xml.slice(change.end,last),change.text);last=change.start;}
  return part.xml.slice(0,last)+pieces.reverse().join("");
}
const root=(part:Part,name:string)=>part.nodes.find(node=>local(tag(node))===name);
function mainBody(part:Part){const document=root(part,"document"),body=document&&find(document,"body");if(!body)throw new Error("Die Vorlage enthält keinen Word-Dokumentkörper.");return body;}
function paragraphStyle(node:Node){const props=find(node,"pPr");return attr(props&&find(props,"pStyle"),"val");}
function canonicalZipPath(name:string):string{
  let decoded=name;
  if(name.includes("%")){
    try{decoded=decodeURIComponent(name);}catch{throw new Error("Ungültige Word-XML-Struktur.");}
    const clean=decoded.endsWith("/")?decoded.slice(0,-1):decoded;
    if(!decoded||decoded.startsWith("/")||decoded.includes("\\")||decoded.includes("\0")||clean.split("/").some(seg=>!seg||seg==="."||seg==="..")||decoded.split("/").length!==name.split("/").length){
      throw new Error("Ungültige Word-XML-Struktur.");
    }
  }
  return decoded.replace(/^\/+/,"").toLowerCase();
}
function findFile(files:{name:string;data:Buffer}[],name:string){const target=name.toLowerCase();return files.find(file=>canonicalZipPath(file.name)===target);}
function partText(files:{name:string;data:Buffer}[],name:string){const file=findFile(files,name);if(!file)throw new Error(`Vorlagenbestandteil fehlt: ${name}`);return file.data.toString("utf8");}
function collectInt32Ids(values:string[]):{used:Set<number>;next:number}{
  const used=new Set<number>();let max=0;
  for(const value of values){
    const trimmed=value.trim();
    if(!/^\d{1,10}$/.test(trimmed))continue;
    const num=Number(trimmed);
    if(num>=0&&num<=MAX_WORD_INT32){used.add(num);if(num>max&&num<MAX_WORD_INT32)max=num;}
  }
  return {used,next:max+1};
}
function nextUnusedInt32(used:Set<number>,start:number):number{
  let candidate=start;
  while(candidate<=MAX_WORD_INT32&&used.has(candidate))candidate++;
  if(candidate<=MAX_WORD_INT32){used.add(candidate);return candidate;}
  for(let i=1;i<=MAX_WORD_INT32;i++)if(!used.has(i)){used.add(i);return i;}
  throw new Error("Keine freie Word-ID verfügbar.");
}
/** Exports must not make Word fetch remote templates/resources or execute active fields. */
function validatePassivePart(part:Part){
  const unsafe:()=>never=()=>{throw new Error("Bitte eine Wordvorlage ohne aktive Inhalte, eingebettete Objekte oder externe Ressourcen verwenden. Bilder müssen eingebettet sein; normale Weblinks sind erlaubt.");};
  const field=(instruction:string)=>{
    if(/^\s*(?:DDEAUTO|DDE|INCLUDETEXT|INCLUDEPICTURE|INCLUDE|LINK|DATABASE|IMPORT|RD|EMBED|CONTROL|HTMLCONTROL|MACROBUTTON)\b/i.test(instruction))unsafe();
    const hyperlink=/^\s*HYPERLINK\b(.*)$/is.exec(instruction);
    if(hyperlink){
      // Alle Tokens inkl. Word-Switches (\l, \o, \t, \*, \h, \m, \n) strikt nach OOXML-Syntax
      // (ECMA-376 §17.16.4.1: nur doppelte Anführungszeichen `"` begrenzen Argumente, nie `'`) parsen.
      const rest=hyperlink[1];
      const tokens:{value:string;quoted:boolean}[]=[];
      const tokenRe=/"((?:\\.|[^"\\])*)"|(\S+)/g;
      let match:RegExpExecArray|null;
      while((match=tokenRe.exec(rest))!==null){
        if(match[1]!==undefined)tokens.push({value:match[1].replace(/\\(.)/g,"$1"),quoted:true});
        else{
          // Unpaarige oder eingebettete doppelte Anführungszeichen würden von Word anders zerlegt.
          if(match[2].includes('"'))unsafe();
          tokens.push({value:match[2],quoted:false});
        }
      }
      let hasBookmark=false;
      const targets:string[]=[];
      for(let i=0;i<tokens.length;i++){
        const tok=tokens[i];
        if(!tok.quoted&&tok.value.startsWith("\\")){
          const flag=tok.value.toLowerCase();
          if(flag==="\\l"){
            if(i+1>=tokens.length)unsafe();
            hasBookmark=true;
            i++;
          }else if(flag==="\\o"||flag==="\\t"){
            if(i+1>=tokens.length)unsafe();
            i++;
          }else if(flag==="\\*"){
            if(i+1>=tokens.length||tokens[i+1].quoted||!/^[a-z]+$/i.test(tokens[i+1].value))unsafe();
            i++;
          }else if(flag==="\\h"||flag==="\\m"||flag==="\\n"){
            continue;
          }else{
            unsafe();
          }
        }else{
          targets.push(tok.value);
        }
      }
      if(targets.length===0){
        if(!hasBookmark)unsafe();
      }else if(targets.length===1){
        try{const url=new URL(targets[0]);if(!["http:","https:","mailto:","tel:"].includes(url.protocol)||url.username||url.password)unsafe();}catch{unsafe();}
      }else{
        unsafe();
      }
    }
  };
  type FieldEntry={instruction:string;checked:boolean};
  function visit(node:Node,fields:FieldEntry[],ns:Map<string,string>,ignorable:Set<string>,hardForbid:boolean,strictFields:boolean,ctx:WordCtx){
    const fullTag=tag(node),name=local(fullTag);
    if(!fullTag)return;
    // Doppelte sicherheitsrelevante Attribut-Lokalnamen (z. B. `x:instr` + `w:instr`) verhindern Namespace-Shadowing,
    // während legitime SVG/VML-Attribute (`href` + `xlink:href`, `id` + `r:id`) erhalten bleiben.
    const {ns:nextNs,ignorable:nextIgnorable,duplicate}=inspectAttrs(node,ns,ignorable,SECURITY_ELEMENTS.has(name));
    if(duplicate)unsafe();
    const nodePrefix=prefix(fullTag);
    const nodeNs=nextNs.get(nodePrefix)??"";
    const isWord=nodeNs===WORD_NS;
    if(name==="altChunk"||name==="delInstrText"||name==="mailMerge"||name==="odso"||name==="attachedTemplate"||name==="subDoc"||name==="frameset")unsafe();

    const isIgnorableNode=nodePrefix!==""&&nextIgnorable.has(nodePrefix);

    if(name==="AlternateContent"){
      // Kein `<mc:AlternateContent>` innerhalb einer offenen Feldanweisung; jeden Zweig isoliert & balanciert prüfen
      // (innerhalb `<w:del>` erlaubt für gelöschte Shapes/Bilder ohne Felder, `hardForbid` wird vererbt).
      const current=fields.at(-1);
      if(current&&!current.checked)unsafe();
      const altHardForbid=hardForbid||isIgnorableNode;
      for(const branch of children(node)){
        const branchTag=tag(branch),branchLocal=local(branchTag);
        if(!branchTag)continue;
        if(branchLocal!=="Choice"&&branchLocal!=="Fallback")unsafe();
        const branchAttrs=inspectAttrs(branch,nextNs,nextIgnorable,false);
        if(branchAttrs.duplicate)unsafe();
        const branchFields:FieldEntry[]=[];
        for(const branchChild of children(branch))visit(branchChild,branchFields,branchAttrs.ns,branchAttrs.ignorable,altHardForbid,true,ctx);
        if(branchFields.length>0)unsafe();
      }
      return;
    }

    if(isWord&&(STORY_CONTAINERS.has(name)||name==="ruby"||name==="object"||name==="hyperlink"||name==="sdt")){
      const current=fields.at(-1);
      if(current&&!current.checked)unsafe();
    }

    if(isWord&&name==="txbxContent"){
      // Textboxen sind eigenständige Word-Stories: nie innerhalb offener Feldanweisungen;
      // innerhalb von `<w:del>` / ignorierten Containern bleiben gelöschte Textboxen ohne Felder erlaubt (`hardForbid` vererbt).
      const current=fields.at(-1);
      if(current&&!current.checked)unsafe();
      const storyHardForbid=hardForbid||isIgnorableNode||(ctx!=="graphics");
      const storyFields:FieldEntry[]=[];
      for(const child of children(node))visit(child,storyFields,nextNs,nextIgnorable,storyHardForbid,true,"block");
      if(storyFields.length>0)unsafe();
      return;
    }

    const forbidFields=hardForbid||isIgnorableNode;

    if(name==="fldSimple"){
      if(!isWord||forbidFields||ctx!=="inline")unsafe();
      const current=fields.at(-1);
      if(current&&!current.checked)unsafe();
      const instrAttr=attrWithNs(node,"instr",nextNs);
      if(!instrAttr||instrAttr.ns!==WORD_NS)unsafe();
      field(instrAttr.value);
    }
    if(name==="fldChar"){
      // `<w:fldChar>` darf nur direkt in `<w:r>` stehen, braucht `w:fldCharType` in `WORD_NS` und darf keine eigenen Feld-Kinder enthalten.
      if(!isWord||forbidFields||ctx!=="run")unsafe();
      const typeAttr=attrWithNs(node,"fldCharType",nextNs);
      if(!typeAttr||typeAttr.ns!==WORD_NS)unsafe();
      const type=typeAttr.value;
      if(type!=="begin"&&type!=="separate"&&type!=="end")unsafe();
      const current=fields.at(-1);
      if(type==="begin"){
        // Verschachtelte Felder innerhalb einer noch offenen Feldanweisung (vor `separate`) erlauben
        // das Zusammensetzen aktiver Befehle (`DD` + `QUOTE "EAUTO"`, `HYPERLINK` + `QUOTE ...`).
        if(current&&!current.checked)unsafe();
        fields.push({instruction:"",checked:false});
      }
      // Nur der erste Trenner beendet die Anweisung; jeder weitere würde denselben Text erneut durchsuchen.
      else if(type==="separate"){
        if(!current){if(strictFields)unsafe();}
        else if(!current.checked){current.checked=true;field(current.instruction);}
      }else{
        if(!current){if(strictFields)unsafe();}
        else{fields.pop();if(!current.checked)field(current.instruction);}
      }
    }
    if(name==="instrText"){
      // `<w:instrText>` darf nur direkt in `<w:r>` stehen und keine Elementkinder enthalten.
      if(!isWord||forbidFields||ctx!=="run"||children(node).some(child=>tag(child)))unsafe();
      const chunk=rawText(node);
      const current=fields.at(-1);
      if(current&&!current.checked)current.instruction+=chunk;
      else field(chunk);
    }
    if(name==="Relationship"){
      const typeAttr=attrWithNs(node,"Type",nextNs),targetAttr=attrWithNs(node,"Target",nextNs),modeAttr=attrWithNs(node,"TargetMode",nextNs);
      if(typeAttr?.prefixed||targetAttr?.prefixed||modeAttr?.prefixed)unsafe();
      const relType=(typeAttr?.value??"").trim(),relTarget=(targetAttr?.value??"").trim(),relMode=(modeAttr?.value??"").trim().toLowerCase();
      if(relMode!==""&&relMode!=="internal"&&relMode!=="external")unsafe();
      if(/[\u0000-\u001f]/.test(relTarget))unsafe();
      if(/\/(?:oleObject|package|control|activeXControl|activeXControlBinary|aFChunk|vbaProject|vbaData|wordVbaData|attachedToolbars|keyMapCustomizations|webextension|webextensiontaskpanes|attachedTemplate|subDocument|frame|mailMergeSource|mailMergeHeaderSource|externalLinkPath|ui\/extensibility|ui\/userCustomization)$/i.test(relType))unsafe();
      if(relMode==="external"||/^[a-z][a-z0-9+.-]*:|^[\\/]{2}/i.test(relTarget)){
        if(relType!=="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink")unsafe();
        try{const url=new URL(relTarget);if(!["http:","https:","mailto:","tel:"].includes(url.protocol)||url.username||url.password)unsafe();}catch{unsafe();}
      }
    }
    // OOXML-Kontext-Zustandsmaschine: verhindert fehlplatzierte Container (`<w:r><w:r>`, `<w:sdt><w:r>`, `<w:p><w:p>`, `<w:p><w:hdr>` usw.)
    // und isoliert eigenständige Stories (`footnote`, `endnote`, `comment`, `docPartBody`).
    let childCtx:WordCtx="none";
    let isolatedStory=false;
    if(isWord){
      const transition=nextWordCtx(ctx,name);
      childCtx=transition.ctx;
      isolatedStory=!!transition.isolatedStory;
    }else if(ctx==="graphics"){
      // DrawingML/VML-Wrapper innerhalb von `<w:drawing>`/`<w:pict>` führen bis zu `<w:txbxContent>`.
      childCtx="graphics";
    }
    const nextHardForbid=hardForbid||isIgnorableNode||childCtx==="none";
    if(isolatedStory){
      const storyFields:FieldEntry[]=[];
      for(const child of children(node))visit(child,storyFields,nextNs,nextIgnorable,nextHardForbid,true,childCtx);
      if(storyFields.length>0)unsafe();
      return;
    }
    for(const child of children(node))visit(child,fields,nextNs,nextIgnorable,nextHardForbid,strictFields,childCtx);
  }
  const fields:FieldEntry[]=[];
  for(const node of part.nodes)visit(node,fields,new Map(),new Set(),false,false,"root");
  for(const {instruction} of fields)field(instruction);
}
function load(buffer:Buffer){
  const files=unzipOffice(buffer);
  const decodedNames=new Map<typeof files[number],string>();
  const seenDecodedZip=new Set<string>();
  for(const file of files){
    const canon=canonicalZipPath(file.name);
    if(seenDecodedZip.has(canon))throw new Error("Ungültige Word-XML-Struktur.");
    seenDecodedZip.add(canon);
    decodedNames.set(file,canon);
    if(/vbaProject|_xmlsignatures\//i.test(file.name)||/vbaProject|_xmlsignatures\//i.test(canon))throw new Error("Bitte eine unsignierte Wordvorlage ohne Makros verwenden.");
    if(/(?:^|\/)(?:activeX|embeddings)\//i.test(file.name)||/(?:^|\/)(?:activeX|embeddings)\//i.test(canon))throw new Error("Bitte eine Wordvorlage ohne Makros, ActiveX oder eingebettete Objekte verwenden.");
  }
  const unprefixedAttr=(node:Node,name:string,ns:Map<string,string>)=>{
    const found=attrWithNs(node,name,ns);
    if(found?.prefixed)throw new Error("Ungültige Word-XML-Struktur.");
    return found?.value??"";
  };
  const strictDecodePartName=(rawName:string)=>{
    let decoded:string;
    try{decoded=decodeURIComponent(rawName);}catch{throw new Error("Ungültige Word-XML-Struktur.");}
    return {raw:`/${rawName.replace(/^\/+/,"")}`.toLowerCase(),decoded:`/${decoded.replace(/^\/+/,"")}`.toLowerCase()};
  };
  const types=partText(files,"[Content_Types].xml"),typePart=parse(types);
  const typeRoot=root(typePart,"Types");
  if(!typeRoot||hasDuplicateLocalAttr(typeRoot))throw new Error("Ungültige Word-XML-Struktur.");
  const typeRootNs=inspectAttrs(typeRoot,new Map(),new Set(),true).ns;
  const typeChildren=children(typeRoot).filter(node=>tag(node));
  if(typeChildren.some(hasDuplicateLocalAttr))throw new Error("Ungültige Word-XML-Struktur.");
  const overrides=new Map<string,string>(),defaults=new Map<string,string>();
  let mainCount=0,mainType="";
  for(const node of typeChildren){
    const name=local(tag(node));
    const nodeNs=inspectAttrs(node,typeRootNs,new Set(),true).ns;
    const rawCt=unprefixedAttr(node,"ContentType",nodeNs);
    if(/macroEnabled|vbaProject|activeX|oleObject/i.test(rawCt))throw new Error("Bitte eine Wordvorlage ohne Makros, ActiveX oder eingebettete Objekte verwenden.");
    if(name==="Override"){
      const rawPart=unprefixedAttr(node,"PartName",nodeNs);
      if(!rawPart)throw new Error("Ungültige Word-XML-Struktur.");
      const {raw,decoded}=strictDecodePartName(rawPart);
      const ct=mediaType(rawCt);
      if(overrides.has(raw)||overrides.has(decoded))throw new Error("Ungültige Word-XML-Struktur.");
      overrides.set(raw,ct);
      if(decoded!==raw)overrides.set(decoded,ct);
      if(decoded==="/word/document.xml"){mainCount++;mainType=ct;}
    }else if(name==="Default"){
      const key=unprefixedAttr(node,"Extension",nodeNs).toLowerCase();
      if(!key||defaults.has(key))throw new Error("Ungültige Word-XML-Struktur.");
      defaults.set(key,mediaType(rawCt));
    }
  }
  if(mainCount!==1||![DOCX_TYPE,DOTX_TYPE].includes(mainType))throw new Error("Bitte eine DOCX- oder DOTX-Vorlage verwenden.");
  const verifyWordRoot=(part:Part,expected:string)=>{
    const node=root(part,expected);
    if(!node)throw new Error("Ungültige Word-XML-Struktur.");
    const ns=inspectAttrs(node,new Map(),new Set(),false).ns;
    const rootNs=ns.get(prefix(tag(node)))??"";
    const wNs=ns.get("w");
    if(rootNs!==WORD_NS||(wNs!==undefined&&wNs!==WORD_NS))throw new Error("Dieses Word-Format wird nicht unterstützt. Bitte als DOCX oder DOTX speichern.");
  };
  const document=parse(partText(files,"word/document.xml")),styles=parse(partText(files,"word/styles.xml"));
  verifyWordRoot(document,"document");
  verifyWordRoot(styles,"styles");
  if(!styleNodes(styles).some(node=>attr(node,"type")==="paragraph"))throw new Error("Die Vorlage enthält keine zuordenbaren Absatzformatvorlagen.");
  const pkgRels=parse(partText(files,"_rels/.rels"));
  const pkgRelsRoot=root(pkgRels,"Relationships");
  if(!pkgRelsRoot)throw new Error("Ungültige Word-XML-Struktur.");
  const officeDocs=children(pkgRelsRoot).filter(node=>local(tag(node))==="Relationship"&&attr(node,"Type").trim()==="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument");
  if(officeDocs.length!==1)throw new Error("Ungültige Word-XML-Struktur.");
  const docTargetMode=attr(officeDocs[0],"TargetMode").trim().toLowerCase();
  const docTarget=canonicalZipPath(attr(officeDocs[0],"Target").trim());
  if((docTargetMode&&docTargetMode!=="internal")||docTarget!=="word/document.xml")throw new Error("Dieses Word-Format wird nicht unterstützt. Bitte als DOCX oder DOTX speichern.");
  const rels=parse(partText(files,"word/_rels/document.xml.rels"));
  if(!root(rels,"Relationships"))throw new Error("Ungültige Word-XML-Struktur.");
  // Bereits geparste Kern-Parts wiederverwenden statt sie ein zweites Mal durch XMLValidator + XMLParser zu schicken.
  const parsedParts=new Map<string,Part>([
    ["[content_types].xml",typePart],
    ["_rels/.rels",pkgRels],
    ["word/document.xml",document],
    ["word/styles.xml",styles],
    ["word/_rels/document.xml.rels",rels],
  ]);
  for(const [optionalPath,expectedRoot] of [["word/settings.xml","settings"],["word/numbering.xml","numbering"]] as const){
    const optFile=findFile(files,optionalPath);
    if(optFile){
      const optPart=parse(optFile.data.toString("utf8"));
      verifyWordRoot(optPart,expectedRoot);
      parsedParts.set(optionalPath,optPart);
    }
  }
  // Office XML parts can have arbitrary extensions; both raw and URI-decoded paths & extensions must be inspected.
  const xmlFiles=files.filter(file=>{
    const canon=decodedNames.get(file)!;
    if(/\.(xml|rels)$/i.test(file.name)||/\.(xml|rels)$/i.test(canon))return true;
    const rawKey=`/${file.name.replace(/^\/+/,"")}`.toLowerCase(),canonKey=`/${canon}`;
    const rawExt=file.name.includes(".")?file.name.split(".").at(-1)!.toLowerCase():"";
    const canonExt=canon.includes(".")?canon.split(".").at(-1)!.toLowerCase():"";
    const cts=[overrides.get(rawKey),overrides.get(canonKey),rawExt?defaults.get(rawExt):undefined,canonExt?defaults.get(canonExt):undefined];
    return cts.some(ct=>ct!==undefined&&/(?:\/xml|\+xml)$/i.test(ct));
  });
  if(xmlFiles.reduce((sum,file)=>sum+file.data.length,0)>MAX_XML_LENGTH)throw new Error("Die Vorlage ist zu umfangreich. Bitte eine kürzere Wordvorlage verwenden.");
  for(const file of xmlFiles)validatePassivePart(parsedParts.get(decodedNames.get(file)!)??parse(file.data.toString("utf8")));
  return {files,types,document,styles};
}
function styleNodes(part:Part){return children(root(part,"styles")??{}).filter(node=>local(tag(node))==="style");}
function chooseStyles(styles:Part):WordStyleMapping{
  const nodes=styleNodes(styles).filter(node=>attr(node,"type")==="paragraph");
  const pick=(candidates:string[],fallback:string)=>candidates.map(candidate=>nodes.find(node=>attr(node,"styleId")===candidate||attr(find(node,"name"),"val")===candidate)).find(Boolean)??nodes.find(node=>attr(node,"styleId")===fallback)??nodes[0];
  const body=attr(nodes.find(node=>attr(node,"default")==="1")??pick(["Standard","Normal"],""),"styleId");
  return {
    body,section:attr(pick(["Bereich","Heading1","berschrift1","heading 1"],body),"styleId"),
    publicTopic:attr(pick(["TOP1","TOP 1","Heading1","berschrift1","heading 1"],body),"styleId"),
    publicSubtopic:attr(pick(["TOP2","TOP 2","Heading2","berschrift2","heading 2"],body),"styleId"),
    nonPublicTopic:attr(pick(["NTOP1","NÖ TOP 1","TOP1","TOP 1","Heading1","berschrift1"],body),"styleId"),
    nonPublicSubtopic:attr(pick(["NTOP2","NÖ TOP 2","TOP2","TOP 2","Heading2","berschrift2"],body),"styleId"),
  };
}
export function inspectWordTemplate(buffer:Buffer):WordTemplateInfo{
  const source=load(buffer),body=children(mainBody(source.document)).filter(node=>tag(node));
  if(body.length>MAX_BLOCKS)throw new Error("Die Vorlage enthält zu viele Absätze (höchstens 10.000). Bitte eine kürzere Wordvorlage verwenden.");
  const styles=chooseStyles(source.styles);
  const topicStyles=new Set([styles.publicTopic,styles.publicSubtopic,styles.nonPublicTopic,styles.nonPublicSubtopic].filter(id=>id!==styles.body));
  const first=body.findIndex(node=>local(tag(node))==="p"&&topicStyles.has(paragraphStyle(node)));
  let last=first;
  for(let i=first;i>=0&&i<body.length;i++)if(topicStyles.has(paragraphStyle(body[i])))last=i;
  let end=Math.max(0,last+1);
  while(end<body.length&&local(tag(body[end]))==="p"&&!descendants(body[end],"bookmarkStart").some(node=>["Ende","ORLINA_AGENDA_END"].includes(attr(node,"name"))))end++;
  const start=first>0&&paragraphStyle(body[first-1])===styles.section?first-1:first;
  const hasPlaceholder=body.some(node=>local(tag(node))==="p"&&text(node).trim()==="{{TAGESORDNUNG}}");
  return {styles:styleNodes(source.styles).filter(node=>attr(node,"type")==="paragraph").map(node=>({id:attr(node,"styleId"),name:attr(find(node,"name"),"val")||attr(node,"styleId")})),
    blocks:body.flatMap((node,index)=>local(tag(node))==="sectPr"?[]:[{index,label:`${index+1}: ${local(tag(node))==="tbl"?"Tabelle – ":""}${text(node).trim().slice(0,110)||"Leerer Absatz / Abschnittswechsel"}`}]),hasPlaceholder,
    configuration:{styles,insertion:hasPlaceholder?"placeholder":first>=0?"replace":"append",start:Math.max(0,start),end},};
}
function validateReplacementBoundary(blocks:Node[],start:number,end:number){
  let depth=0;const depths=[0],markers=new Map<string,{start?:number;end?:number}>();
  for(const [index,block] of blocks.entries()){
    for(const field of descendants(block,"fldChar")){
      const type=attr(field,"fldCharType");if(type==="begin")depth++;else if(type==="end")depth--;
      if(depth<0)throw new Error("Die Vorlage enthält ein unvollständiges Wordfeld.");
    }
    depths.push(depth);
    for(const kind of ["bookmark","commentRange"]){
      for(const suffix of ["Start","End"]){
        const markerName=kind+suffix;
        const found=local(tag(block))===markerName?[block,...descendants(block,markerName)]:descendants(block,markerName);
        for(const node of found){const key=`${kind}:${attr(node,"id")}`,entry=markers.get(key)??{};entry[suffix==="Start"?"start":"end"]=index;markers.set(key,entry);}
      }
    }
  }
  const inside=(index:number)=>index>=start&&index<end;
  if(depth!==0||depths[start]!==0||depths[end]!==0||[...markers.values()].some(marker=>marker.start!==undefined&&marker.end!==undefined&&inside(marker.start)!==inside(marker.end)))throw new Error("Der Musterbereich darf Textmarken, Kommentare oder Wordfelder nicht zerschneiden. Bitte den Bereich erweitern oder einen eigenen Platzhalter verwenden.");
}
export function validateWordConfiguration(buffer:Buffer,configuration:MeetingWordConfiguration){
  const info=inspectWordTemplate(buffer);
  if(!configuration||!configuration.styles||Object.keys(wordStyleRoles).some(role=>!info.styles.some(style=>style.id===configuration.styles[role as keyof WordStyleMapping])))throw new Error("Bitte jeder Rolle eine vorhandene Absatzformatvorlage zuordnen.");
  if(!["replace","placeholder","append"].includes(configuration.insertion))throw new Error("Bitte eine gültige Einfügeposition wählen.");
  if(configuration.insertion==="placeholder"&&!info.hasPlaceholder)throw new Error("Der Platzhalter {{TAGESORDNUNG}} muss allein in einem Absatz stehen.");
  if(configuration.insertion==="replace"&&(!Number.isInteger(configuration.start)||!Number.isInteger(configuration.end)||configuration.start<0||configuration.end<=configuration.start||configuration.end>info.blocks.length))throw new Error("Bitte einen gültigen Musterbereich wählen (Ende ist das erste zu erhaltende Element).");
  const source=load(buffer),blocks=children(mainBody(source.document)).filter(node=>tag(node));
  if(configuration.insertion==="replace")validateReplacementBoundary(blocks,configuration.start,configuration.end);
  if(configuration.insertion==="placeholder"){
    const indexes=blocks.flatMap((node,index)=>local(tag(node))==="p"&&text(node).trim()==="{{TAGESORDNUNG}}"?[index]:[]);
    if(indexes.length!==1||descendants(blocks[indexes[0]],"sdt").length||descendants(blocks[indexes[0]],"sectPr").length)throw new Error("Bitte genau einen einfachen Platzhalterabsatz ohne Inhaltssteuerelement oder Abschnittswechsel verwenden.");
    validateReplacementBoundary(blocks,indexes[0],indexes[0]+1);
  }
  return configuration;
}

export type WordExportLine=string|{text:string;href?:string;bold?:boolean};
export type WordExportTopic={id:number;parentId:number|null;section:AgendaSection;number:string;title:string;lines:WordExportLine[]};
export type WordExportContent={topics:WordExportTopic[];settings:AgendaSettings;values:Record<string,string>};
function ensureNsOnRoot(xml:string,element:string,nsPrefix:string,nsUri:string):string{
  const part=parse(xml),rootNode=root(part,element);
  if(!rootNode)throw new Error("Ungültige Word-XML-Struktur.");
  const ns=inspectAttrs(rootNode,new Map(),new Set(),false).ns;
  const existing=ns.get(nsPrefix);
  if(existing&&existing!==nsUri)throw new Error("Dieses Word-Format wird nicht unterstützt. Bitte als DOCX oder DOTX speichern.");
  const {start}=bounds(part,rootNode),gt=openTagEnd(part.xml,start),selfClosing=part.xml[gt-1]==="/";
  const prefixDecl=existing?"":` xmlns:${nsPrefix}="${nsUri}"`;
  if(!prefixDecl&&!selfClosing)return part.xml;
  const head=part.xml.slice(start,selfClosing?gt-1:gt);
  const replacement=selfClosing?`${head}${prefixDecl}></${tag(rootNode)}>`:`${head}${prefixDecl}>`;
  return part.xml.slice(0,start)+replacement+part.xml.slice(gt+1);
}
function ensureWordPrefix(xml:string,element:string){return ensureNsOnRoot(xml,element,"w",WORD_NS);}
function appendBeforeRootClose(xml:string,element:string,addition:string):string{
  const part=parse(xml),rootNode=root(part,element);
  if(!rootNode)throw new Error("Ungültige Word-XML-Struktur.");
  const {start,end}=bounds(part,rootNode),gt=openTagEnd(part.xml,start);
  if(part.xml[gt-1]==="/")return part.xml.slice(0,gt-1)+`>${addition}</${tag(rootNode)}>`+part.xml.slice(gt+1);
  const closeStart=part.xml.lastIndexOf("</",end-1);
  if(closeStart<=gt)throw new Error("Ungültige Word-XML-Struktur.");
  return part.xml.slice(0,closeStart)+addition+part.xml.slice(closeStart);
}
function paragraph(style:string,value:string,props="",bookmark?:{id:number;name:string},link?:{id:string;style:string},bold=false){
  const run=`<w:r>${link||bold?`<w:rPr>${link?(link.style?`<w:rStyle w:val="${wordXmlEscape(link.style)}"/>`:'<w:u w:val="single"/>'):""}${bold?'<w:b w:val="1"/><w:bCs w:val="1"/>':""}</w:rPr>`:""}<w:t xml:space="preserve">${wordXmlEscape(value)}</w:t></w:r>`;
  const content=link?`<w:hyperlink r:id="${link.id}" w:history="1">${run}</w:hyperlink>`:run;
  return `<w:p><w:pPr><w:pStyle w:val="${wordXmlEscape(style)}"/>${props}</w:pPr>${bookmark?`<w:bookmarkStart w:id="${bookmark.id}" w:name="${bookmark.name}"/>`:""}${content}${bookmark?`<w:bookmarkEnd w:id="${bookmark.id}"/>`:""}</w:p>`;
}
/** Derive numbering geometry from the actual mapped styles; never modify their definitions. */
function numbering(source:ReturnType<typeof load>,mapping:WordStyleMapping,settings:AgendaSettings){
  let xml=findFile(source.files,"word/numbering.xml")?.data.toString("utf8")??`<?xml version="1.0" encoding="UTF-8"?><w:numbering xmlns:w="${WORD_NS}"></w:numbering>`;
  xml=ensureWordPrefix(xml,"numbering");const part=parse(xml),numRoot=root(part,"numbering")!,nodes=children(numRoot),styles=new Map(styleNodes(source.styles).reverse().map(node=>[attr(node,"styleId"),node]));
  const effective=(id:string):{numId:string;level:number}|null=>{
    for(const seen=new Set<string>();id&&!seen.has(id);){
      seen.add(id);const node=styles.get(id);if(!node)return null;
      const props=find(node,"pPr"),num=props&&find(props,"numPr"),numId=num&&attr(find(num,"numId"),"val");
      if(numId&&numId!=="0")return {numId,level:Number(attr(find(num!,"ilvl"),"val")||0)};
      id=attr(find(node,"basedOn"),"val");
    }
    return null;
  };
  const level=(style:string,seen=new Set<string>()):Node|undefined=>{
    if(seen.has(style))return;seen.add(style);const info=effective(style);if(!info)return;
    const instance=nodes.find(node=>local(tag(node))==="num"&&attr(node,"numId")===info.numId),aid=instance&&attr(find(instance,"abstractNumId"),"val");
    const abstract=nodes.find(node=>local(tag(node))==="abstractNum"&&attr(node,"abstractNumId")===aid);
    if(!abstract)return;const direct=children(abstract).find(node=>local(tag(node))==="lvl"&&Number(attr(node,"ilvl"))===info.level);
    if(direct)return direct;const link=attr(find(abstract,"numStyleLink"),"val");return link?level(link,seen):undefined;
  };
  const abstractIds=collectInt32Ids(nodes.filter(n=>local(tag(n))==="abstractNum").map(n=>attr(n,"abstractNumId")));
  const numIds=collectInt32Ids(nodes.filter(n=>local(tag(n))==="num").map(n=>attr(n,"numId")));
  const ids={} as Record<AgendaSection,number>,abstracts:string[]=[],instances:string[]=[];
  for(const section of agendaSections(settings).filter(section=>section!=="opening")){
    const roles=section==="public"?[mapping.publicTopic,mapping.publicSubtopic]:[mapping.nonPublicTopic,mapping.nonPublicSubtopic];
    const format=(section==="public"?settings.publicNumbering??"arabic":settings.nonPublicNumbering??"roman")==="roman"?"upperRoman":"decimal";
    const levels=roles.map((style,index)=>{
      const original=level(style),props=original&&find(original,"pPr"),run=original&&find(original,"rPr");
      // Preserve list indents/tabs/fonts, while the configured numbering controls labels.
      return `<w:lvl w:ilvl="${index}"><w:start w:val="1"/><w:numFmt w:val="${index===0?format:"decimal"}"/><w:pStyle w:val="${wordXmlEscape(style)}"/><w:lvlText w:val="${index===0?"%1":"%1.%2"}"/><w:lvlJc w:val="left"/>${props?raw(part,props):""}${run?raw(part,run):""}</w:lvl>`;
    }).join("");
    const abstractId=nextUnusedInt32(abstractIds.used,abstractIds.next);abstractIds.next=abstractId+1;
    const numId=nextUnusedInt32(numIds.used,numIds.next);numIds.next=numId+1;
    abstracts.push(`<w:abstractNum w:abstractNumId="${abstractId}"><w:multiLevelType w:val="multilevel"/>${levels}</w:abstractNum>`);
    instances.push(`<w:num w:numId="${numId}"><w:abstractNumId w:val="${abstractId}"/></w:num>`);ids[section]=numId;
  }
  // Schema order: every abstractNum, then every num, then the optional numIdMacAtCleanup.
  const nums=nodes.filter(node=>local(tag(node))==="num"),cleanup=nodes.find(node=>local(tag(node))==="numIdMacAtCleanup");
  const rootEnd=bounds(part,numRoot).end,closeAt=part.xml.lastIndexOf("</",rootEnd-1);
  const instancesAt=nums.length?bounds(part,nums.at(-1)!).end:cleanup?bounds(part,cleanup).start:closeAt,abstractsAt=nums.length?bounds(part,nums[0]).start:instancesAt;
  xml=patch(part,abstractsAt===instancesAt?[{start:instancesAt,end:instancesAt,text:abstracts.join("")+instances.join("")}]:[{start:abstractsAt,end:abstractsAt,text:abstracts.join("")},{start:instancesAt,end:instancesAt,text:instances.join("")}]);
  ids.opening=ids.public;
  return {xml,ids};
}
function fillMetadata(xml:string,values:Record<string,string>){
  const part=parse(xml),patches:Patch[]=[];const document=root(part,"document");if(!document)return xml;
  const aliases:Record<string,string>={Ort:"ORT",Datum:"DATUM",Beginn:"BEGINN",Sitzungsleitung:"SITZUNGSLEITUNG",Sitzungstitel:"SITZUNGSTITEL",Gremium:"GREMIUM"};
  const patched=new Set<Node>();let placeholders=0;
  for(const control of descendants(document,"sdt")){
    const props=find(control,"sdtPr"),content=find(control,"sdtContent"),alias=props&&attr(find(props,"alias"),"val");
    const key=alias&&aliases[alias],value=key?values[key]:undefined;
    if(!props||!content||value===undefined||find(props,"dataBinding")||(!find(props,"text")&&!find(props,"date")))continue;
    const texts=descendants(content,"t").filter(node=>!patched.has(node));if(!texts.length)continue;
    for(const [index,node] of texts.entries()){patched.add(node);patches.push({...bounds(part,node),text:filledText(part,node,index===0?value:"")});}
    const showing=find(props,"showingPlcHdr");if(showing&&!patched.has(showing)){
      patched.add(showing);
      patches.push({...bounds(part,showing),text:""});
      for(const style of descendants(content,"rStyle"))if(!patched.has(style)&&/placeholder|platzhalter/i.test(attr(style,"val"))){patched.add(style);patches.push({...bounds(part,style),text:""});}
    }
    const date=find(props,"date");if(date&&!patched.has(date)&&values.ISO_DATUM!==undefined){patched.add(date);const dateXml=raw(part,date).replace(/\s(?:[\w.-]+:)?fullDate\s*=\s*(?:"[^"]*"|'[^']*')/,"");const updated=values.ISO_DATUM?dateXml.replace(/<[^\s/>]+/,first=>first+` w:fullDate="${wordXmlEscape(values.ISO_DATUM)}"`):dateXml;patches.push({...bounds(part,date),text:updated});}
  }
  for(const node of descendants(document,"p")){
    const texts=descendants(node,"t").filter(t=>!patched.has(t));if(!texts.length)continue;
    const joined=texts.map(text).join("");
    if(!/\{\{(?:SITZUNGSTITEL|GREMIUM|DATUM|BEGINN|ORT|SITZUNGSLEITUNG)\}\}/.test(joined))continue;
    // Patch only text nodes; runs, formatting, controls and surrounding markup survive.
    const matches=[...joined.matchAll(/\{\{(SITZUNGSTITEL|GREMIUM|DATUM|BEGINN|ORT|SITZUNGSLEITUNG)\}\}/g)];
    let offset=0;const ranges=texts.map(t=>{const start=offset;offset+=text(t).length;return {node:t,start,end:offset,value:text(t)};});
    if((placeholders+=matches.length)>MAX_PLACEHOLDERS)throw new Error("Die Vorlage enthält zu viele Platzhalter.");
    // Beide Listen sind sortiert: gemeinsam durchlaufen, statt je Platzhalter alle Textstücke neu zusammenzusetzen.
    let next=0;
    for(const range of ranges){
      const pieces:string[]=[];let from=0;
      while(next<matches.length&&matches[next].index!+matches[next][0].length<=range.start)next++;
      for(let i=next;i<matches.length&&matches[i].index!<range.end;i++){
        const start=matches[i].index!;
        pieces.push(range.value.slice(from,Math.max(from,start-range.start)),start>=range.start?values[matches[i][1]]??"":"");
        from=Math.min(range.value.length,start+matches[i][0].length-range.start);
      }
      if(from||pieces.length)range.value=pieces.join("")+range.value.slice(from);
    }
    // Ein Textfeld ist ein Absatz im Absatz: Sein Text ist mit dem äußeren schon ersetzt.
    for(const range of ranges){patched.add(range.node);patches.push({...bounds(part,range.node),text:filledText(part,range.node,range.value)});}
  }
  return patch(part,patches);
}
/** Resolve linked headers/footers before sections move, so their appearance cannot depend on the new predecessor. */
function sectionProperties(part:Part){
  const inherited=new Map<string,{kind:string;xml:string}>(),result=new Map<Node,string>();
  for(const section of descendants(root(part,"document")!,"sectPr")){
    const references=children(section).filter(node=>["headerReference","footerReference"].includes(local(tag(node))));
    for(const reference of references)if(["default","first","even"].includes(attr(reference,"type"))){const kind=local(tag(reference));inherited.set(`${kind}:${attr(reference,"type")}`,{kind,xml:raw(part,reference)});}
    const original=raw(part,section),base=bounds(part,section).start;
    const kept:string[]=[];let from=0;
    for(const reference of references){const b=bounds(part,reference);kept.push(original.slice(from,b.start-base));from=b.end-base;}
    let remaining=kept.join("")+original.slice(from);
    const gt=openTagEnd(remaining,0);
    if(remaining[gt-1]==="/")remaining=remaining.slice(0,gt-1)+`></${tag(section)}>`;
    const ordered=[...inherited.values()].sort((a,b)=>(a.kind==="headerReference"?0:1)-(b.kind==="headerReference"?0:1));
    const opening=openTagEnd(remaining,0)+1;
    result.set(section,remaining.slice(0,opening)+ordered.map(ref=>ref.xml).join("")+remaining.slice(opening));
  }
  return result;
}
/** Patch only the document body, numbering and field-refresh flag; opaque package parts stay byte-identical. */
export function buildWordFromTemplate(buffer:Buffer,configuration:MeetingWordConfiguration,content:WordExportContent):Buffer{
  validateWordConfiguration(buffer,configuration);const source=load(buffer),mapping=configuration.styles;
  // Platzhalterposition vor dem Befüllen der Metadaten ermitteln: ein Metadatenwert `{{TAGESORDNUNG}}` darf keinen zweiten Platzhalter erzeugen.
  let placeholderIndex=-1;
  if(configuration.insertion==="placeholder"){
    const origBlocks=children(mainBody(source.document)).filter(node=>tag(node));
    const indexes=origBlocks.flatMap((node,index)=>local(tag(node))==="p"&&text(node).trim()==="{{TAGESORDNUNG}}"?[index]:[]);
    if(indexes.length!==1||descendants(origBlocks[indexes[0]],"sectPr").length)throw new Error("Bitte genau einen Platzhalterabsatz ohne Abschnittswechsel verwenden.");
    placeholderIndex=indexes[0];
  }
  // Vor dem Einfügen der TOPs: Platzhalter gelten nur für die Vorlage, nicht für frei eingegebenen TOP-Text.
  source.document=parse(fillMetadata(ensureWordPrefix(source.document.xml,"document"),content.values));
  const part=source.document,body=mainBody(part),blocks=children(body).filter(node=>tag(node)),patches:Patch[]=[],nums=numbering(source,mapping,content.settings);
  const docRoot=root(part,"document")!;
  const bmStarts=descendants(docRoot,"bookmarkStart"),bmEnds=descendants(docRoot,"bookmarkEnd");
  const bmIds=collectInt32Ids([...bmStarts,...bmEnds].map(node=>attr(node,"id")));
  const usedBookmarkNames=new Set(bmStarts.map(node=>attr(node,"name")));
  let bmSeed=bmIds.next;
  while(content.topics.some(topic=>usedBookmarkNames.has(`Orlina${bmSeed}_TOP${topic.id}`)))bmSeed++;
  const bmPrefix=`Orlina${bmSeed}_`,bookmarks=new Map<number,{id:number;name:string}>();
  for(const topic of content.topics){
    const id=nextUnusedInt32(bmIds.used,bmIds.next);bmIds.next=id+1;
    bookmarks.set(topic.id,{id,name:`${bmPrefix}TOP${topic.id}`});
  }
  const relPart=parse(partText(source.files,"word/_rels/document.xml.rels")),relRoot=root(relPart,"Relationships")!;
  const usedIds=new Set(children(relRoot).map(node=>attr(node,"Id"))),hyperlinks=new Map<string,string>();
  const hyperlinkStyle=attr(styleNodes(source.styles).find(node=>attr(node,"type")==="character"&&/^(hyperlink|internet link)$/i.test(attr(find(node,"name"),"val"))),"styleId");
  function cardLink(href:string){
    const url=new URL(href);if(!["http:","https:"].includes(url.protocol)||url.username||url.password)throw new Error("Ungültiger Kartenlink.");
    const target=url.href;let id=hyperlinks.get(target);
    if(!id){id=`orlinaCard${hyperlinks.size+1}`;while(usedIds.has(id))id+="x";usedIds.add(id);hyperlinks.set(target,id);}return id;
  }
  const sectionContent=(section:AgendaSection)=>{
    let xml=section==="opening"?"":paragraph(mapping.section,agendaSectionLabels[section],'<w:keepNext/><w:numPr><w:numId w:val="0"/></w:numPr><w:outlineLvl w:val="0"/>');
    const topics=content.topics.filter(topic=>topic.section===section);
    if(!topics.length&&section!=="opening")xml+=paragraph(mapping.body,"Keine TOPs in diesem Bereich eingeplant.");
    for(const topic of topics){
      const child=topic.parentId!=null,style=section!=="non_public"?(child?mapping.publicSubtopic:mapping.publicTopic):(child?mapping.nonPublicSubtopic:mapping.nonPublicTopic);
      xml+=paragraph(style,topic.title,`<w:keepNext/><w:numPr><w:ilvl w:val="${child?1:0}"/><w:numId w:val="${nums.ids[section]}"/></w:numPr><w:outlineLvl w:val="${child?1:0}"/>`,bookmarks.get(topic.id));
      for(const line of topic.lines){
        if(typeof line==="string")for(const paragraphText of line.split(/\r?\n/))xml+=paragraph(mapping.body,paragraphText);
        else for(const paragraphText of line.text.split(/\r?\n/))xml+=paragraph(mapping.body,paragraphText,"",undefined,line.href?{id:cardLink(line.href),style:hyperlinkStyle}:undefined,line.bold);
      }
    }
    return xml;
  };
  let start:number,end:number;
  if(configuration.insertion==="placeholder"){
    const target=blocks[placeholderIndex];
    if(!target||descendants(target,"sectPr").length)throw new Error("Bitte genau einen Platzhalterabsatz ohne Abschnittswechsel verwenden.");
    ({start,end}=bounds(part,target));patches.push({start,end,text:agendaSections(content.settings).map(sectionContent).join("")});
  }else if(configuration.insertion==="append"){
    const section=blocks.find(node=>local(tag(node))==="sectPr");const at=section?bounds(part,section).start:part.xml.lastIndexOf("</",bounds(part,body).end-1);start=at;end=at;patches.push({start,end,text:agendaSections(content.settings).map(sectionContent).join("")});
  }else{
    const selected=blocks.slice(configuration.start,configuration.end);start=bounds(part,selected[0]).start;end=bounds(part,selected.at(-1)!).end;
    const breaks=selected.flatMap(node=>descendants(node,"sectPr").map(section=>({node,section})));
    const terminal=blocks.find(node=>local(tag(node))==="sectPr");
    let replacement="";
    if(breaks.length===0){replacement+=agendaSections(content.settings).map(sectionContent).join("");}
    else{
      // Section properties belong to the preceding content. Retain front matter and
      // move the existing public/nonpublic page systems with their semantic section.
      if(breaks.length!==2||!terminal)throw new Error("Der Musterbereich enthält eine komplexe Abschnittsstruktur. Bitte einen einzelnen Platzhalterabsatz in einer vorbereiteten Vorlage verwenden.");
      const first=breaks[0],second=breaks[1];
      const between=blocks.slice(blocks.indexOf(first.node)+1,blocks.indexOf(second.node));
      const originals=new Set(between.map(text).map(value=>value.replace(/\s+/g," ").trim()).filter(value=>value===agendaSectionLabels.public||value===agendaSectionLabels.non_public));
      if(originals.size!==1)throw new Error("Die Seitenabschnitte können keinem Tagesordnungsbereich sicher zugeordnet werden. Bitte einen Platzhalter verwenden.");
      const middleIsNonPublic=originals.has(agendaSectionLabels.non_public);
      const resolved=sectionProperties(part);
      const sectionProps={public:resolved.get(middleIsNonPublic?terminal:second.section)!,non_public:resolved.get(middleIsNonPublic?second.section:terminal)!};
      const order=agendaSections(content.settings).filter(section=>section!=="opening");
      replacement=sectionContent("opening")+raw(part,first.node)+sectionContent(order[0])+`<w:p><w:pPr>${sectionProps[order[0]]}</w:pPr></w:p>`+sectionContent(order[1]);
      patches.push({...bounds(part,terminal),text:sectionProps[order[1]]});
    }
    patches.push({start,end,text:replacement});
  }
  // Replace cached TOC entries as well: never ship stale sample TOPs or page references.
  // Auch über mehrere `<w:instrText>`-Runs verteilte TOC-Anweisungen zusammenhängend auswerten;
  // Textboxen/AlternateContent bleiben isoliert, überlappende TOC-Blöcke werden zusammengefasst und `<w:sectPr>` erhalten.
  const tocStack:{instruction:string;separated:boolean;startIdx:number}[]=[];
  const tocRanges:{startIdx:number;endIdx:number}[]=[];
  const walkTocFields=(el:Node,blockIdx:number)=>{
    const elLocal=local(tag(el));
    if(elLocal==="txbxContent"||elLocal==="AlternateContent")return;
    if(elLocal==="fldChar"){
      const kind=attr(el,"fldCharType");
      if(kind==="begin")tocStack.push({instruction:"",separated:false,startIdx:blockIdx});
      else if(kind==="separate"){const top=tocStack.at(-1);if(top)top.separated=true;}
      else if(kind==="end"){
        const popped=tocStack.pop();
        if(popped&&tocStack.length===0&&/^\s*TOC(?:\s|$)/i.test(popped.instruction)&&!/\\[caf]\b/i.test(popped.instruction)){
          const prev=tocRanges.at(-1);
          if(prev&&popped.startIdx<=prev.endIdx)prev.endIdx=Math.max(prev.endIdx,blockIdx);
          else tocRanges.push({startIdx:popped.startIdx,endIdx:blockIdx});
        }
      }
      return;
    }
    if(elLocal==="instrText"){const top=tocStack.at(-1);if(top&&!top.separated)top.instruction+=rawText(el);return;}
    for(const child of children(el))walkTocFields(child,blockIdx);
  };
  for(const [blockIdx,node] of blocks.entries()){
    const begin=bounds(part,node).start;
    if(begin>=start&&begin<end)continue;
    walkTocFields(node,blockIdx);
  }
  if(tocRanges.length){
    const field='<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>';
    const tocStyles=styleNodes(source.styles);
    const tocStyleIds=[1,2].map(level=>attr(tocStyles.find(style=>attr(find(style,"name"),"val").toLowerCase()===`toc ${level}`),"styleId")||mapping.body);
    const tocStyle=(level:number)=>tocStyleIds[level-1];
    const entries=agendaSections(content.settings).flatMap(section=>[
      ...(section==="opening"?[]:[{value:agendaSectionLabels[section],level:1,anchor:""}]),
      ...content.topics.filter(topic=>topic.section===section).map(topic=>({value:`${topic.number} ${topic.title}`,level:topic.parentId==null?1:2,anchor:bookmarks.get(topic.id)!.name})),
    ]);
    if(entries.length){
      for(const range of tocRanges){
        const preservedSectPrs=blocks.slice(range.startIdx,range.endIdx+1).flatMap(block=>descendants(block,"sectPr"));
        const trailingSectPr=preservedSectPrs.length?raw(part,preservedSectPrs.at(-1)!):"";
        const cache=entries.map((entry,index)=>`<w:p><w:pPr><w:pStyle w:val="${wordXmlEscape(tocStyle(entry.level))}"/>${index===entries.length-1?trailingSectPr:""}</w:pPr>${index===0?field:""}${entry.anchor?`<w:hyperlink w:anchor="${entry.anchor}">`:""}<w:r><w:t>${wordXmlEscape(entry.value)}</w:t></w:r>${entry.anchor?"</w:hyperlink>":""}${index===entries.length-1?'<w:r><w:fldChar w:fldCharType="end"/></w:r>':""}</w:p>`).join("");
        patches.push({start:bounds(part,blocks[range.startIdx]).start,end:bounds(part,blocks[range.endIdx]).end,text:cache});
      }
    }
  }
  let document=patch(part,patches);
  if(hyperlinks.size)document=ensureNsOnRoot(document,"document","r",REL_NS);
  parse(document);
  const files=source.files.map(file=>{
    const lower=canonicalZipPath(file.name);
    if(lower==="word/document.xml")return {...file,data:Buffer.from(document)};
    if(lower==="[content_types].xml"){
      const typePart=parse(source.types),typeRoot=root(typePart,"Types")!;
      const dotxPatches:Patch[]=[];
      for(const node of children(typeRoot)){
        if(local(tag(node))!=="Override")continue;
        const rawPart=attr(node,"PartName");
        let decodedPart="";
        try{decodedPart=`/${decodeURIComponent(rawPart).replace(/^\/+/,"")}`.toLowerCase();}catch{decodedPart=`/${rawPart.replace(/^\/+/,"")}`.toLowerCase();}
        if(decodedPart==="/word/document.xml"&&mediaType(attr(node,"ContentType"))===DOTX_TYPE){
          dotxPatches.push({...bounds(typePart,node),text:`<${tag(node)} PartName="${wordXmlEscape(rawPart)}" ContentType="${DOCX_TYPE}"/>`});
        }
      }
      return {...file,data:Buffer.from(dotxPatches.length?patch(typePart,dotxPatches):source.types)};
    }
    if(lower==="word/numbering.xml")return {...file,data:Buffer.from(nums.xml)};
    if(lower==="word/settings.xml"){
      const settings=ensureWordPrefix(file.data.toString("utf8"),"settings"),settingsPart=parse(settings),settingsRoot=root(settingsPart,"settings")!;
      const clean=patch(settingsPart,descendants(settingsRoot,"updateFields").map(node=>({...bounds(settingsPart,node),text:""})));
      return {...file,data:Buffer.from(appendBeforeRootClose(clean,"settings",'<w:updateFields w:val="false"/>'))};
    }
    return file;
  });
  function ensurePart(name:string,data:Buffer,contentType:string,relationshipType:string){
    const lowerName=name.toLowerCase(),normalizedPart=`/${lowerName}`;
    if(!findFile(files,name))files.push({name,data});
    const types=findFile(files,"[Content_Types].xml")!,typeXml=types.data.toString("utf8"),typePart=parse(typeXml),typeRoot=root(typePart,"Types")!;
    const typePrefix=tag(typeRoot).includes(":")?tag(typeRoot).split(":")[0]+":":"";
    const hasOverride=children(typeRoot).some(node=>{
      if(local(tag(node))!=="Override")return false;
      const rawPart=attr(node,"PartName");
      try{return `/${decodeURIComponent(rawPart).replace(/^\/+/,"")}`.toLowerCase()===normalizedPart;}
      catch{return `/${rawPart.replace(/^\/+/,"")}`.toLowerCase()===normalizedPart;}
    });
    if(!hasOverride)types.data=Buffer.from(appendBeforeRootClose(typeXml,"Types",`<${typePrefix}Override PartName="/${name}" ContentType="${contentType}"/>`));
    const rel=findFile(files,"word/_rels/document.xml.rels");if(!rel)throw new Error("Word-Beziehungen fehlen.");
    const relXml=rel.data.toString("utf8"),relPart=parse(relXml),relRoot=root(relPart,"Relationships")!,rels=children(relRoot),relPrefix=tag(relRoot).includes(":")?tag(relRoot).split(":")[0]+":":"";
    if(!rels.some(node=>attr(node,"Type").trim()===relationshipType)){
      const used=new Set(rels.map(node=>attr(node,"Id")));let id="orlina"+name.replace(/[^a-z]/gi,"");while(used.has(id))id+="x";
      rel.data=Buffer.from(appendBeforeRootClose(relXml,"Relationships",`<${relPrefix}Relationship Id="${id}" Type="${relationshipType}" Target="${name.slice(5)}"/>`));
    }
  }
  ensurePart("word/numbering.xml",Buffer.from(nums.xml),"application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml","http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering");
  ensurePart("word/settings.xml",Buffer.from(`<w:settings xmlns:w="${WORD_NS}"><w:updateFields w:val="false"/></w:settings>`),"application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml","http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings");
  if(hyperlinks.size){
    const rel=findFile(files,"word/_rels/document.xml.rels")!,relPrefix=tag(relRoot).includes(":")?tag(relRoot).split(":")[0]+":":"";
    const additions=[...hyperlinks].map(([target,id])=>`<${relPrefix}Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${wordXmlEscape(target)}" TargetMode="External"/>`).join("");
    rel.data=Buffer.from(appendBeforeRootClose(rel.data.toString("utf8"),"Relationships",additions));
  }
  // Verify the package we actually return, including every XML part and CRC.
  const output=zip(files);load(output);document="";return output;
}
