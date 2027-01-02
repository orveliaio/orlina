// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

/** PDF, PNG, JPEG und Office-Dateien sind bereits komprimiert: erneutes Packen bringt kaum etwas und blockiert den Server. */
const COMPRESSED = [Buffer.from("%PDF-"), Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("PK\x03\x04")];
const isCompressed = (data: Buffer) => COMPRESSED.some((magic) => data.subarray(0, magic.length).equals(magic));

/**
 * Minimaler ZIP-Container (deflate oder unkomprimiert, ohne Zip64). Dateinamen werden als UTF-8
 * geschrieben und das General-Purpose-Flag-Bit 11 gesetzt, damit Umlaute in
 * Entpackern korrekt erscheinen.
 */
export function zip(files: { name: string; data: Buffer }[]): Buffer {
  const UTF8 = 0x0800; // Flag-Bit 11: Dateiname ist UTF-8
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // Ohne Zip64 sind höchstens 65.535 Einträge und 4 GB möglich. Sollte ein Aufrufer das je
  // erreichen, lieber klar scheitern als einen kaputten ZIP bauen.
  const tooLarge = () => new Error("ZIP zu groß (über 4 GB oder 65.535 Dateien, Zip64 nicht unterstützt).");
  if (files.length > 0xffff) throw tooLarge();
  for (const f of files) {
    if (offset > 0xffffffff || f.data.length > 0xffffffff) throw tooLarge();
    const nameBuf = Buffer.from(f.name, "utf8");
    const crc = crc32(f.data);
    const stored = isCompressed(f.data), method = stored ? 0 : 8;
    const comp = stored ? f.data : deflateRawSync(f.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(method, 8); // 0 = unkomprimiert, 8 = deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // Datum 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(UTF8, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(central);
  // Auch der letzte Eintrag und das Verzeichnis müssen innerhalb der 32-Bit-Grenze liegen.
  if (offset > 0xffffffff || offset + centralBuf.length > 0xffffffff) throw tooLarge();
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/** Read a bounded, CRC-checked Office ZIP without extracting paths to disk. */
export function unzipOffice(buffer: Buffer): {name:string;data:Buffer}[] {
  const fail=()=>{throw new Error("Invalid or unsupported Office ZIP.");};
  if(buffer.length<22||buffer.length>25*1024*1024)return fail();
  let end=-1;
  for(let i=buffer.length-22;i>=Math.max(0,buffer.length-65557);i--){
    if(buffer.readUInt32LE(i)===0x06054b50&&i+22+buffer.readUInt16LE(i+20)===buffer.length){end=i;break;}
  }
  if(end<0)return fail();
  const count=buffer.readUInt16LE(end+10),size=buffer.readUInt32LE(end+12),offset=buffer.readUInt32LE(end+16);
  if(buffer.readUInt16LE(end+4)||buffer.readUInt16LE(end+6)||buffer.readUInt16LE(end+8)!==count||count>2048||offset+size!==end)return fail();
  type Entry={name:string;method:number;crc:number;expanded:number;local:number;dataStart:number;dataEnd:number};
  const entries:Entry[]=[],names=new Set<string>();
  let cursor=offset,total=0,totalCompressed=0;
  for(let i=0;i<count;i++){
    if(cursor+46>end||buffer.readUInt32LE(cursor)!==0x02014b50)return fail();
    const flags=buffer.readUInt16LE(cursor+8),method=buffer.readUInt16LE(cursor+10),crc=buffer.readUInt32LE(cursor+16),compressed=buffer.readUInt32LE(cursor+20),expanded=buffer.readUInt32LE(cursor+24);
    const nameLength=buffer.readUInt16LE(cursor+28),extra=buffer.readUInt16LE(cursor+30),comment=buffer.readUInt16LE(cursor+32),local=buffer.readUInt32LE(cursor+42);
    const next=cursor+46+nameLength+extra+comment;
    if(next>end||flags&1||![0,8].includes(method)||buffer.readUInt16LE(cursor+34)||expanded>32*1024*1024||(total+=expanded)>64*1024*1024||(totalCompressed+=compressed)>offset)return fail();
    const name=buffer.subarray(cursor+46,cursor+46+nameLength).toString("utf8");
    const segments=(name.endsWith("/")?name.slice(0,-1):name).split("/");
    const lower=name.toLowerCase();
    if(!name||name.startsWith("/")||name.includes("\\")||name.includes("\0")||segments.some(part=>!part||part===".."||part===".")||names.has(lower))return fail();
    names.add(lower);
    if(local+30>offset||buffer.readUInt32LE(local)!==0x04034b50||buffer.readUInt16LE(local+8)!==method)return fail();
    const localNameLength=buffer.readUInt16LE(local+26),localExtra=buffer.readUInt16LE(local+28),dataStart=local+30+localNameLength+localExtra,dataEnd=dataStart+compressed;
    if(dataEnd>offset||!buffer.subarray(local+30,local+30+localNameLength).equals(buffer.subarray(cursor+46,cursor+46+nameLength)))return fail();
    entries.push({name,method,crc,expanded,local,dataStart,dataEnd});
    cursor=next;
  }
  if(cursor!==end)return fail();
  // Überlappende oder mehrfach referenzierte Local-Entry-Bereiche vor der Dekompression ablehnen (Schutz vor CPU-DoS durch mehrfach geteilte Deflate-Streams).
  const byOffset=[...entries].sort((a,b)=>a.local-b.local);
  for(let i=1;i<byOffset.length;i++){
    if(byOffset[i-1].dataEnd>byOffset[i].local)return fail();
  }
  const files:{name:string;data:Buffer}[]=[];
  for(const entry of entries){
    const packed=buffer.subarray(entry.dataStart,entry.dataEnd);
    const data=entry.method===0?Buffer.from(packed):inflateRawSync(packed,{maxOutputLength:Math.max(1,entry.expanded)});
    if(data.length!==entry.expanded||crc32(data)!==entry.crc)return fail();
    if(!entry.name.endsWith("/"))files.push({name:entry.name,data});
  }
  return files;
}
