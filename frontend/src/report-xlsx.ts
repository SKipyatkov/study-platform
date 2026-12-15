// Simple OOXML spreadsheet with inline text. No formulas, macros or remote links.
export type Sheet = {name:string, rows:(number|string|null)[][]}
const encode = (s:string)=>new TextEncoder().encode(s)
const xml = (s:string)=>s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
const ns='http://schemas.openxmlformats.org/'
const rel=ns+'officeDocument/2006/relationships'
const main=ns+'spreadsheetml/2006/main'
const format='application/vnd.openxmlformats-officedocument.spreadsheetml.'
const links=(paths:string[],type:string)=>`<Relationships xmlns="${ns}package/2006/relationships">${paths.map((path,i)=>`<Relationship Id="rId${i+1}" Type="${rel}/${type}" Target="${path}"/>`).join('')}</Relationships>`
function sheet({rows}:Sheet){
  const cols=rows[0].map((_,i)=>{
    const width=rows.reduce((n,r)=>Math.max(n,String(r[i]??'').length+4),13)
    return `<col min="${i+1}" max="${i+1}" width="${Math.min(width,55)}" customWidth="1"/>`
  }).join('')
  const data=rows.map((r,i)=>`<row r="${i+1}">${r.map((v,j)=>{
    const ref=String.fromCharCode(65+j)+(i+1)
    if(v===null)return ''
    return typeof v==='number'?`<c r="${ref}"><v>${v}</v></c>`:`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`
  }).join('')}</row>`).join('')
  return `<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${data}</sheetData><autoFilter ref="A1:${String.fromCharCode(64+rows[0].length)}${rows.length}"/></worksheet>`
}
export function workbook(sheets:Sheet[]){
  const paths=sheets.map((_,i)=>'worksheets/sheet'+(i+1)+'.xml')
  const files:Record<string,string>={
    '[Content_Types].xml':`<Types xmlns="${ns}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${format}sheet.main+xml"/>${paths.map(p=>`<Override PartName="/xl/${p}" ContentType="${format}worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels':links(['xl/workbook.xml'],'officeDocument'),
    'xl/workbook.xml':`<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${sheets.map((s,i)=>`<sheet name="${xml(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':links(paths,'worksheet')
  }
  sheets.forEach((s,i)=>files['xl/'+paths[i]]=sheet(s))
  return zip(files)
}
// ZIP STORE. Paths are generated internally, all ASCII.
function zip(files:Record<string,string>){
  const blocks:BlobPart[]=[], directory:BlobPart[]=[]
  let offset=0,size=0
  for(const [path,content] of Object.entries(files)){
    const name=encode(path),bytes=encode(content)
    let crc=-1
    for(const byte of bytes){
      crc^=byte
      for(let b=0;b<8;b++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)
    }
    const header=new DataView(new ArrayBuffer(30))
    header.setUint32(0,0x04034b50,true)
    header.setUint16(4,20,true)
    header.setUint16(12,33,true)
    header.setUint32(14,~crc,true)
    header.setUint32(18,bytes.length,true)
    header.setUint32(22,bytes.length,true)
    header.setUint16(26,name.length,true)
    const entry=new DataView(new ArrayBuffer(46))
    entry.setUint32(0,0x02014b50,true)
    entry.setUint16(4,20,true)
    new Uint8Array(entry.buffer,6,26).set(new Uint8Array(header.buffer,4))
    entry.setUint32(42,offset,true)
    blocks.push(header.buffer,name,bytes)
    directory.push(entry.buffer,name)
    size+=46+name.length
    offset+=30+name.length+bytes.length
  }
  const end=new DataView(new ArrayBuffer(22))
  end.setUint32(0,0x06054b50,true)
  end.setUint16(8,directory.length/2,true)
  end.setUint16(10,directory.length/2,true)
  end.setUint32(12,size,true)
  end.setUint32(16,offset,true)
  return new Blob([...blocks,...directory,end.buffer],{type:format+'sheet'})
}
