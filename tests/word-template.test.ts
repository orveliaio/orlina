// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {XMLValidator} from "fast-xml-parser";
import {unzipOffice,zip} from "../lib/zip";
import {inspectWordTemplate,buildWordFromTemplate,validateWordConfiguration,type WordExportContent} from "../lib/meetings/word-template";
import {wordTemplateFixture} from "./word-template-fixture";
const content:WordExportContent={settings:{},values:{ORT:'Room <&> $&'},topics:[{id:1,parentId:null,section:'public',number:'1',title:'Public <&> topic',lines:['Description','Outcome']},{id:2,parentId:1,section:'public',number:'1.1',title:'Child topic',lines:[]},{id:3,parentId:null,section:'non_public',number:'I',title:'Confidential topic',lines:['Vertraulich']}]};
const xml=(bytes:Buffer,name='word/document.xml')=>unzipOffice(bytes).find(file=>file.name===name)!.data.toString('utf8');

test('Word export preserves opaque parts, uses real styles and numbering, and converts DOTX to DOCX',()=>{
 for(const numbering of [false,true])for(const lineEndings of [false,true]){
  const template=wordTemplateFixture({numbering,lineEndings}),info=inspectWordTemplate(template),before=unzipOffice(template),result=buildWordFromTemplate(template,info.configuration,content),after=unzipOffice(result);
  assert.equal(info.configuration.styles.publicTopic,'TOP1');assert.equal(info.configuration.styles.nonPublicTopic,'NTOP1');assert.equal(info.configuration.insertion,'placeholder');
  const changed=new Set(['word/document.xml','word/numbering.xml','word/settings.xml','[Content_Types].xml','word/_rels/document.xml.rels']);
  for(const file of before)if(!changed.has(file.name))assert.deepEqual(after.find(f=>f.name===file.name)?.data,file.data,file.name);
  for(const file of after)if(/\.(xml|rels)$/.test(file.name))assert.equal(XMLValidator.validate(file.data.toString('utf8')),true,file.name);
  const document=xml(result);assert.match(document,/w:pStyle w:val="TOP1"/);assert.match(document,/w:pStyle w:val="TOP2"/);assert.match(document,/w:pStyle w:val="NTOP1"/);
  assert.match(document,/Public &lt;&amp;&gt; topic/);assert.match(document,/Room &lt;&amp;&gt; \$&amp;/);assert.doesNotMatch(document,/TAGESORDNUNG/);assert.ok(document.indexOf('Public &lt;')<document.indexOf('Confidential topic'));
  assert.doesNotMatch(document,/>1 Public/,'no duplicate manual/automatic numbering');
  assert.match(xml(result,'word/numbering.xml'),/upperRoman/);assert.match(xml(result,'word/numbering.xml'),/w:lvlText w:val="%1.%2"/);
  assert.match(xml(result,'word/settings.xml'),/w:updateFields w:val="false"/);assert.doesNotMatch(xml(result,'[Content_Types].xml'),/template.main/);
  assert.match(xml(result,'word/_rels/document.xml.rels'),/numbering.xml/);
  assert.ok(document.includes('Signature'));assert.ok(document.includes('Keep this letterhead'));
 }
});
test('mapped sample block replacement keeps the following signature table and respects section order',()=>{
 const template=wordTemplateFixture({placeholder:false}),info=inspectWordTemplate(template);
 assert.equal(info.configuration.insertion,'replace');
 const result=buildWordFromTemplate(template,info.configuration,{...content,settings:{firstSection:'non_public',publicNumbering:'roman',nonPublicNumbering:'arabic'}});
 assert.doesNotMatch(xml(result),/Old sample/);assert.match(xml(result),/Signature/);assert.ok(xml(result).indexOf('Confidential topic')<xml(result).indexOf('Public &lt;'));
 assert.throws(()=>validateWordConfiguration(template,{...info.configuration,styles:{...info.configuration.styles,body:'missing'}}),/Absatzformatvorlage/);
 assert.throws(()=>validateWordConfiguration(template,{...info.configuration,end:0}),/Musterbereich/);
});
test('Word upload rejects broken archives, CRC mismatches, macros and DTDs',()=>{
 assert.throws(()=>inspectWordTemplate(Buffer.from('Not a zip')));
 const bytes=wordTemplateFixture();const corrupt=Buffer.from(bytes);corrupt[50]^=255;assert.throws(()=>inspectWordTemplate(corrupt));
 const files=unzipOffice(bytes);assert.throws(()=>inspectWordTemplate(zip([...files,{name:'word/vbaProject.bin',data:Buffer.from('macro')}])),/Makros/);
 assert.throws(()=>inspectWordTemplate(zip(files.map(f=>f.name==='customXml/item1.xml'?{...f,data:Buffer.from('<!DOCTYPE x [<!ENTITY ex SYSTEM "file:///etc/passwd">]><x>&ex;</x>')}:f))),/XML/);
 assert.throws(()=>inspectWordTemplate(zip([...files,{name:'../evil',data:Buffer.from('bad')}])),/ZIP/);
});
test('templates with very many paragraphs are read quickly up to a clear limit',()=>{
 const filled=(count:number)=>zip(unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('<w:body>',`<w:body>${'<w:p/>'.repeat(count)}`))}:file));
 const started=performance.now(),info=inspectWordTemplate(filled(9_000));
 assert.ok(performance.now()-started<5_000);
 assert.deepEqual(info.blocks.map(block=>block.index),info.blocks.map((_,index)=>index));
 assert.match(info.blocks[0].label,/^1: Leerer Absatz/);assert.match(info.blocks[9_000].label,/^9001: Keep this letterhead/);
 assert.throws(()=>inspectWordTemplate(filled(200_000)),/zu viele Absätze/);
});
test('new numbering definitions keep the order Word requires',()=>{
 const template=zip(unzipOffice(wordTemplateFixture({numbering:true})).map(file=>file.name==='word/numbering.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</w:numbering>','<w:numIdMacAtCleanup w:val="1"/></w:numbering>'))}:file));
 const numbering=xml(buildWordFromTemplate(template,inspectWordTemplate(template).configuration,content),'word/numbering.xml');
 const order=[...numbering.matchAll(/<w:(abstractNum|num|numIdMacAtCleanup) /g)].map(match=>match[1]);
 assert.ok(order.filter(name=>name==='num').length>1);
 assert.deepEqual(order,[...order].sort((a,b)=>['abstractNum','num','numIdMacAtCleanup'].indexOf(a)-['abstractNum','num','numIdMacAtCleanup'].indexOf(b)));
});
test('provided official DOTX replaces samples while preserving section geometry and every opaque part',{skip:!process.env.ORLINA_WORD_TEMPLATE_FIXTURE},async()=>{
 const template=await readFile(process.env.ORLINA_WORD_TEMPLATE_FIXTURE!),info=inspectWordTemplate(template);
 assert.equal(info.configuration.insertion,'replace');assert.equal(info.configuration.styles.publicTopic,'TOP1');assert.equal(info.configuration.styles.nonPublicSubtopic,'NTOP2');
 for(const firstSection of ['public','non_public'] as const){
  const result=buildWordFromTemplate(template,info.configuration,{...content,settings:{firstSection}}),before=unzipOffice(template),after=unzipOffice(result);
  for(const file of before)if(!['word/document.xml','word/numbering.xml','word/settings.xml','[Content_Types].xml'].includes(file.name))assert.deepEqual(after.find(f=>f.name===file.name)?.data,file.data,file.name);
  const document=xml(result);assert.doesNotMatch(document,/Begrüßung|Sachverhalt in ein bis drei|Titel des Tagesordnungspunkts|Toc243741/);assert.match(document,/Unterschrift Sitzungsleitung/);
  assert.equal((document.match(/<w:sectPr\b/g)||[]).length,(xml(template).match(/<w:sectPr\b/g)||[]).length);
  assert.equal(document.indexOf('Confidential topic')<document.indexOf('Public &lt;'),firstSection==='non_public');
 }
});

test('empty numbering/settings roots and missing settings are expanded without corrupting generic templates',()=>{
 const source=wordTemplateFixture();
 for(const missing of [false,true]){
  const files=unzipOffice(source).filter(f=>!missing||f.name!=="word/settings.xml").map(f=>f.name==="word/settings.xml"?{...f,data:Buffer.from('<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')}:f);
  files.push({name:"word/numbering.xml",data:Buffer.from('<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')});
  const template=zip(files),result=buildWordFromTemplate(template,inspectWordTemplate(template).configuration,content);
  assert.match(xml(result,'word/numbering.xml'),/w:abstractNum/);assert.match(xml(result,'word/settings.xml'),/w:updateFields/);
 }
});

test('replacement boundaries cannot split Word fields or bookmarks',()=>{
 const files=unzipOffice(wordTemplateFixture());
 for(const marker of ['field','bookmark']){
  const template=zip(files.map(file=>{
   if(file.name!=='word/document.xml')return file;
   const begin=marker==='field'?'<w:fldChar w:fldCharType="begin"/>':'<w:bookmarkStart w:id="90" w:name="Crossing"/>';
   const end=marker==='field'?'<w:fldChar w:fldCharType="end"/>':'<w:bookmarkEnd w:id="90"/>';
   let document=file.data.toString('utf8');
   document=marker==='field'?document.replace('<w:body>','<w:body><w:p><w:r>'+begin+'</w:r></w:p>'):document.replace('<w:p><w:r><w:rPr>','<w:p>'+begin+'<w:r><w:rPr>');
   document=document.replace('<w:tbl>',marker==='field'?'<w:p><w:r>'+end+'</w:r></w:p><w:tbl>':'<w:p>'+end+'</w:p><w:tbl>');
   return {...file,data:Buffer.from(document)};
  }));
  const info=inspectWordTemplate(template);assert.throws(()=>buildWordFromTemplate(template,info.configuration,content),/zerschneiden/);
 }
});

test('append insertion stays inside a document body without explicit section properties',()=>{
 const template=zip(unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace(/<w:sectPr>[^]*?<\/w:sectPr>/,''))}:file));
 const info=inspectWordTemplate(template),result=buildWordFromTemplate(template,{...info.configuration,insertion:'append'},content),document=xml(result);
 assert.ok(document.indexOf('Confidential topic')<document.indexOf('</w:body>'));
});

test('Word export keeps the template title and uses actual hyperlink relationships for card links',()=>{
 const template=wordTemplateFixture(),info=inspectWordTemplate(template);
 const legacy={...info.configuration,styles:{...info.configuration.styles,title:"obsolete-unused-style"}};
 const href="https://orlina.example/intern/card/42?view=full&from=agenda";
 const result=buildWordFromTemplate(template,legacy,{...content,topics:[{...content.topics[0],lines:[{text:"Interne Karte: "+href,href},"Text with https://not-auto-linked.example"]}]}),document=xml(result),rels=xml(result,'word/_rels/document.xml.rels');
 assert.match(document,/Keep this letterhead/);assert.doesNotMatch(document,/w:pStyle w:val="Titel"/);assert.match(document,/<w:hyperlink r:id="orlinaCard1"/);assert.match(rels,/TargetMode="External"/);assert.match(rels,/card\/42\?view=full&amp;from=agenda/);
 assert.doesNotMatch(rels,/not-auto-linked/);assert.doesNotMatch(document,/Beginn:|Sitzungsleitung:/);
 assert.throws(()=>buildWordFromTemplate(template,info.configuration,{...content,topics:[{...content.topics[0],lines:[{text:"bad",href:"javascript:alert(1)"}]}]}),/Kartenlink/);
});
test('opening topics precede both areas, share public numbering and stay before the first original section break',{skip:!process.env.ORLINA_WORD_TEMPLATE_FIXTURE},async()=>{
 const template=await readFile(process.env.ORLINA_WORD_TEMPLATE_FIXTURE!),info=inspectWordTemplate(template);
 const result=buildWordFromTemplate(template,info.configuration,{...content,settings:{firstSection:'non_public'},topics:[{id:9,parentId:null,section:'opening',number:'1',title:'Opening regularities',lines:[]},{...content.topics[0],number:'2'},content.topics[2]]}),document=xml(result);
 assert.ok(document.indexOf('Opening regularities')<document.indexOf('Confidential topic'));assert.ok(document.lastIndexOf('Opening regularities')<document.indexOf('<w:sectPr'));
 const opening=document.slice(document.lastIndexOf('Opening regularities')-250,document.lastIndexOf('Opening regularities'));
 assert.match(opening,/w:pStyle w:val="TOP1"/);
});

test('Word export disables automatic field recalculation even when a template enables it with another prefix',()=>{
 const files=unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/settings.xml'?{...file,data:Buffer.from('<x:settings xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><x:updateFields x:val="true"/><x:compat/></x:settings>')}:file);
 const template=zip(files),output=buildWordFromTemplate(template,inspectWordTemplate(template).configuration,content),settings=xml(output,'word/settings.xml');
 assert.match(settings,/<w:updateFields w:val="false"\/>/);assert.doesNotMatch(settings,/<x:updateFields/);assert.match(settings,/<x:compat\/>/);
});

test('Word templates reject active fields, embedded objects and external resources while preserving safe hyperlinks',()=>{
 const source=unzipOffice(wordTemplateFixture());
 const document=(addition:string)=>zip(source.map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</w:body>',addition+'</w:body>'))}:file));
 for(const instruction of ['DDEAUTO server topic item','INCLUDETEXT "https://attacker.example/remote.docx"','INCLUDEPICTURE "file:///private/image.png"','LINK Excel.Sheet.12 file item','DATABASE source']){
  assert.throws(()=>inspectWordTemplate(document(`<w:p><w:fldSimple w:instr='${instruction}'/></w:p>`)),/aktive Inhalte/);
 }
 assert.throws(()=>inspectWordTemplate(document('<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> DD</w:instrText></w:r><w:r><w:instrText>EAUTO server topic item</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>')),/aktive Inhalte/);
 assert.throws(()=>inspectWordTemplate(document('<w:altChunk r:id="html"/>')),/aktive Inhalte/);
 for(const [type,target] of [['attachedTemplate','https://attacker.example/template.dotm'],['image','https://attacker.example/tracking.png'],['hyperlink','file:///private/document'],['hyperlink','javascript:alert(1)']]){
  const bytes=zip(source.map(file=>file.name==='word/_rels/document.xml.rels'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</Relationships>',`<Relationship Id="unsafe" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}" TargetMode="External"/></Relationships>`))}:file));
  assert.throws(()=>inspectWordTemplate(bytes),/aktive Inhalte/);
 }
 assert.throws(()=>inspectWordTemplate(zip([...source,{name:'word/embeddings/object.bin',data:Buffer.from('embedded OLE')}])),/eingebettete Objekte/);
 const disguisedObject=zip(source.map(file=>file.name==='word/_rels/document.xml.rels'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</Relationships>','<Relationship Id="object" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="custom.bin"/></Relationships>'))}:file).concat({name:'word/custom.bin',data:Buffer.from('embedded OLE with an arbitrary filename')}));
 assert.throws(()=>inspectWordTemplate(disguisedObject),/aktive Inhalte/);
 const disguisedXml=zip(source.map(file=>file.name==='[Content_Types].xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</Types>','<Override PartName="/word/custom.dat" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>'))}:file).concat({name:'word/custom.dat',data:Buffer.from('<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:fldSimple w:instr="DDEAUTO server topic item"/></w:p></w:hdr>')}));
 assert.throws(()=>inspectWordTemplate(disguisedXml),/aktive Inhalte/);
 const disguised=zip(source.map(file=>file.name==='[Content_Types].xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</Types>','<Override PartName="/word/innocent.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>'))}:file));
 assert.throws(()=>inspectWordTemplate(disguised),/Makros/);
 const safe=zip(source.map(file=>file.name==='word/_rels/document.xml.rels'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</Relationships>','<Relationship Id="safe" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/" TargetMode="External"/></Relationships>'))}:file));
 assert.doesNotThrow(()=>buildWordFromTemplate(safe,inspectWordTemplate(safe).configuration,content));
});

test('empty meeting metadata clears sample control values and stale dates without changing unknown controls',()=>{
 const controls='<w:sdt><w:sdtPr><w:alias w:val="Ort"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>OLD ROOM</w:t></w:r></w:p></w:sdtContent></w:sdt><w:sdt><w:sdtPr><w:alias w:val="Datum"/><w:date w:fullDate=\'2000-01-01T00:00:00Z\'><w:dateFormat w:val="dd.MM.yyyy"/></w:date></w:sdtPr><w:sdtContent><w:p><w:r><w:t>OLD DATE</w:t></w:r></w:p></w:sdtContent></w:sdt><w:sdt><w:sdtPr><w:alias w:val="Anwesenheit"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Keep manual attendance</w:t></w:r></w:p></w:sdtContent></w:sdt>';
 const template=zip(unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('<w:body>','<w:body>'+controls))}:file));
 const info=inspectWordTemplate(template);
 const empty=xml(buildWordFromTemplate(template,info.configuration,{...content,values:{ORT:'',DATUM:'',ISO_DATUM:''}}));
 assert.doesNotMatch(empty,/OLD ROOM|OLD DATE|fullDate=/);assert.match(empty,/Keep manual attendance/);
 const filled=xml(buildWordFromTemplate(template,info.configuration,{...content,values:{ORT:'New room',DATUM:'10.11.2026',ISO_DATUM:'2026-11-10T17:00:00.000Z'}}));
 assert.match(filled,/w:fullDate="2026-11-10T17:00:00.000Z"/);assert.doesNotMatch(filled,/2000-01-01/);assert.match(filled,/New room/);
});

test('Word export removes XML-forbidden Unicode while retaining valid supplementary characters',()=>{
 const template=wordTemplateFixture(),info=inspectWordTemplate(template);
 const document=xml(buildWordFromTemplate(template,info.configuration,{...content,topics:[{...content.topics[0],title:'Valid 😀 text\uFFFE\uFFFF\uD800'}]}));
 assert.match(document,/Valid 😀 text/);assert.doesNotMatch(document,/[\uFFFE\uFFFF\uD800]/u);
});

test('empty text controls receive meeting metadata',()=>{
 const control='<w:sdt><w:sdtPr><w:alias w:val="Ort"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:t/></w:r></w:p></w:sdtContent></w:sdt>';
 const template=zip(unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('<w:body>','<w:body>'+control))}:file));
 const document=xml(buildWordFromTemplate(template,inspectWordTemplate(template).configuration,content));
 assert.match(document.match(/<w:sdt>[^]*?<\/w:sdt>/)![0],/<w:t>Room &lt;&amp;&gt; \$&amp;<\/w:t>/);
});

test('reordered Word sections retain inherited headers inside empty section properties',()=>{
 const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
 const document=`<w:document xmlns:w="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>Letterhead</w:t></w:r></w:p><w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="header"/></w:sectPr></w:pPr></w:p><w:p><w:r><w:t>Nicht öffentlicher Teil</w:t></w:r></w:p><w:p><w:pPr><w:sectPr/></w:pPr></w:p><w:p><w:r><w:t>Öffentlicher Teil</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`;
 const source=unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(document)}:file.name==='word/_rels/document.xml.rels'?{...file,data:Buffer.from(file.data.toString('utf8').replace('</Relationships>','<Relationship Id="header" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/></Relationships>'))}:file);
 const template=zip(source),info=inspectWordTemplate(template),result=xml(buildWordFromTemplate(template,{...info.configuration,insertion:'replace',start:1,end:5},content));
 assert.equal((result.match(/<w:sectPr><w:headerReference/g)??[]).length,3,'each retained section explicitly owns its inherited header reference');
 assert.doesNotMatch(result,/<w:sectPr\/><w:headerReference/);
});
test('the pattern range ends at an ORLINA_AGENDA_END bookmark; other bookmark names are ignored',()=>{
 const withBookmark=(name:string)=>{
  const files=unzipOffice(wordTemplateFixture({placeholder:false})).map(file=>file.name!=='word/document.xml'?file:{...file,data:Buffer.from(file.data.toString('utf8').replace('<w:tbl>',`<w:p><w:r><w:t>Kept notes</w:t></w:r></w:p><w:p><w:bookmarkStart w:id="91" w:name="${name}"/><w:r><w:t>End marker</w:t></w:r><w:bookmarkEnd w:id="91"/></w:p><w:tbl>`))});
  return inspectWordTemplate(zip(files)).configuration.end;
 };
 const unmarked=withBookmark('Other');
 assert.equal(withBookmark('ORLINA_AGENDA_END'),unmarked-1,'the marked paragraph and everything after it are kept');
 assert.equal(withBookmark('AGENDA_END'),unmarked);
});

test('crafted blanks, placeholders and field instructions are handled in linear time',()=>{
 const make=(insert:string)=>zip(unzipOffice(wordTemplateFixture()).map(file=>file.name==='word/document.xml'?{...file,data:Buffer.from(file.data.toString('utf8').replace('<w:body>',()=>`<w:body>${insert}`))}:file));
 const values={...content.values,DATUM:'01.01.2027',ISO_DATUM:'2027-01-01T10:00:00.000Z'};
 const run=(file:Buffer)=>{const info=inspectWordTemplate(file);return xml(buildWordFromTemplate(file,info.configuration,{...content,values}));};
 const blanks=make(`<w:sdt><w:sdtPr><w:alias w:val="Datum"/><w:date w:x="1"${' '.repeat(400_000)}/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>x</w:t></w:r></w:p></w:sdtContent></w:sdt>`);
 const instructions=make(`<w:p><w:r><w:fldChar w:fldCharType="begin"/><w:instrText xml:space="preserve">${' '.repeat(200_000)}</w:instrText>${'<w:instrText>x</w:instrText><w:fldChar w:fldCharType="separate"/>'.repeat(10_000)}<w:fldChar w:fldCharType="end"/></w:r></w:p>`);
 let started=performance.now();
 assert.match(run(blanks),/<w:date w:fullDate="2027-01-01T10:00:00\.000Z" w:x="1"/);inspectWordTemplate(instructions);
 assert.ok(performance.now()-started<5_000);
 started=performance.now();
 assert.throws(()=>run(make(`<w:p>${'<w:r><w:t>{{ORT}}</w:t></w:r>'.repeat(8_000)}</w:p>`)),/zu viele Platzhalter/);
 assert.ok(performance.now()-started<5_000);
});
test('placeholders split over several runs keep the surrounding text of each run',()=>{
 const run=(text:string)=>`<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
 const file=zip(unzipOffice(wordTemplateFixture()).map(entry=>entry.name==='word/document.xml'?{...entry,data:Buffer.from(entry.data.toString('utf8').replace('<w:body>',()=>`<w:body><w:p>${run('am {{DA')}${run('TUM')}${run('}} in {{ORT}}{{ORT')}${run('}}, {{BEGINN}} Uhr')}${run(' Ende')}</w:p>`))}:entry));
 const info=inspectWordTemplate(file),document=xml(buildWordFromTemplate(file,info.configuration,{...content,values:{ORT:'Raum',DATUM:'01.01.2027',BEGINN:'10:00'}}));
 assert.deepEqual([...document.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].slice(0,5).map(match=>match[1]),['am 01.01.2027','',' in RaumRaum',', 10:00 Uhr',' Ende']);
});

test('placeholders work inside text boxes and never touch text typed into a TOP',()=>{
 const box='<w:txbxContent><w:p><w:r><w:t>Sitzung am {{DATUM}}</w:t></w:r></w:p></w:txbxContent>';
 const variant=(insert:string)=>zip(unzipOffice(wordTemplateFixture()).map(entry=>entry.name==='word/document.xml'?{...entry,data:Buffer.from(entry.data.toString('utf8').replace('<w:document ','<w:document xmlns:v="urn:schemas-microsoft-com:vml" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ').replace('<w:body>',()=>`<w:body><w:p><w:r>${insert}</w:r></w:p>`))}:entry));
 const [topic]=content.topics,topics=[{...topic,lines:['Text {{DATUM}} im TOP']}];
 for(const [insert,count] of [[`<w:pict><v:textbox>${box}</v:textbox></w:pict>`,1],[`<mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx>${box}</wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox>${box}</v:textbox></w:pict></mc:Fallback></mc:AlternateContent>`,2]] as const){
  const file=variant(insert),info=inspectWordTemplate(file),document=xml(buildWordFromTemplate(file,info.configuration,{...content,topics,values:{...content.values,DATUM:'01.01.2027'}}));
  assert.equal(document.match(/Sitzung am 01\.01\.2027/g)?.length,count);
  assert.match(document,/Text \{\{DATUM\}\} im TOP/);
 }
});
