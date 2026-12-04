import JSZip from "jszip";
import type { Buffer } from "node:buffer";

export interface ChartSpec {
  /** 1-based worksheet index (sheet1.xml, sheet2.xml, ...). */
  sheetIndex: number;
  sheetName: string;
  title: string;
  /** Row holding the series label (e.g. the "p95 (ms)" header). */
  headerRow: number;
  firstRow: number;
  lastRow: number;
  categories: string[];
  values: number[];
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sheetRef(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

function chartXml(spec: ChartSpec): string {
  const ref = sheetRef(spec.sheetName);
  const count = spec.categories.length;
  const catPoints = spec.categories
    .map((category, index) => `<c:pt idx="${index}"><c:v>${xmlEscape(category)}</c:v></c:pt>`)
    .join("");
  const valPoints = spec.values
    .map((value, index) => {
      const safe = Number.isFinite(value) ? value : 0;
      return `<c:pt idx="${index}"><c:v>${safe}</c:v></c:pt>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:roundedCorners val="0"/>
<c:chart>
<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${xmlEscape(spec.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>
<c:autoTitleDeleted val="0"/>
<c:plotArea><c:layout/>
<c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/><c:varyColors val="0"/>
<c:ser><c:idx val="0"/><c:order val="0"/>
<c:tx><c:strRef><c:f>${xmlEscape(ref)}!$G$${spec.headerRow}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>p95 (ms)</c:v></c:pt></c:strCache></c:strRef></c:tx>
<c:cat><c:strRef><c:f>${xmlEscape(ref)}!$A$${spec.firstRow}:$A$${spec.lastRow}</c:f><c:strCache><c:ptCount val="${count}"/>${catPoints}</c:strCache></c:strRef></c:cat>
<c:val><c:numRef><c:f>${xmlEscape(ref)}!$G$${spec.firstRow}:$G$${spec.lastRow}</c:f><c:numCache><c:formatCode>0</c:formatCode><c:ptCount val="${count}"/>${valPoints}</c:numCache></c:numRef></c:val>
</c:ser>
<c:gapWidth val="60"/><c:axId val="500001"/><c:axId val="500002"/>
</c:barChart>
<c:catAx><c:axId val="500001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="500002"/></c:catAx>
<c:valAx><c:axId val="500002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="500001"/><c:numFmt formatCode="0" sourceLinked="0"/></c:valAx>
</c:plotArea><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/>
</c:chart>
</c:chartSpace>`;
}

function drawingXml(chartIndex: number, spec: ChartSpec): string {
  const anchorRow = Math.max(0, spec.firstRow - 1);
  const fromCol = 9;
  const toCol = 19;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<xdr:twoCellAnchor>
<xdr:from><xdr:col>${fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${anchorRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
<xdr:to><xdr:col>${toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${anchorRow + 18}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
<xdr:graphicFrame macro="">
<xdr:nvGraphicFramePr><xdr:cNvPr id="${chartIndex + 1}" name="Chart ${chartIndex}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></a:graphicData></a:graphic>
</xdr:graphicFrame>
<xdr:clientData/>
</xdr:twoCellAnchor>
</xdr:wsDr>`;
}

const DRAWING_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing";
const CHART_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart";

function addRelationship(relsXml: string, id: string, type: string, target: string): string {
  const relationship = `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`;
  return relsXml.replace("</Relationships>", `${relationship}</Relationships>`);
}

function nextRelationshipId(relsXml: string): string {
  let max = 0;
  for (const match of relsXml.matchAll(/Id="rId(\d+)"/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return `rId${max + 1}`;
}

/**
 * ExcelJS does not author DrawingML charts, so the workbook is post-processed:
 * a native bar chart part, drawing part and worksheet relationship are added
 * for each stage sheet. Excel/LibreOffice render these as normal charts.
 */
export async function injectCharts(buffer: Buffer, specs: ChartSpec[]): Promise<Buffer> {
  if (specs.length === 0) return buffer;

  const zip = await JSZip.loadAsync(buffer);

  const contentTypesFile = zip.file("[Content_Types].xml");
  if (!contentTypesFile) throw new Error("xlsx is missing [Content_Types].xml");
  let contentTypes = await contentTypesFile.async("string");
  const additions: string[] = [];
  specs.forEach((_, index) => {
    const chartPart = index + 1;
    additions.push(
      `<Override PartName="/xl/charts/chart${chartPart}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
    );
    additions.push(
      `<Override PartName="/xl/drawings/drawing${chartPart}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
    );
  });
  contentTypes = contentTypes.replace("</Types>", `${additions.join("")}</Types>`);
  zip.file("[Content_Types].xml", contentTypes);

  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    const part = index + 1;

    zip.file(`xl/charts/chart${part}.xml`, chartXml(spec));
    zip.file(`xl/drawings/drawing${part}.xml`, drawingXml(part, spec));
    zip.file(
      `xl/drawings/_rels/drawing${part}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${CHART_REL}" Target="../charts/chart${part}.xml"/></Relationships>`,
    );

    const relsPath = `xl/worksheets/_rels/sheet${spec.sheetIndex}.xml.rels`;
    const existing = zip.file(relsPath);
    let rels: string;
    if (existing) {
      rels = await existing.async("string");
    } else {
      rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    }
    const relId = nextRelationshipId(rels);
    rels = addRelationship(rels, relId, DRAWING_REL, `../drawings/drawing${part}.xml`);
    zip.file(relsPath, rels);

    const sheetPath = `xl/worksheets/sheet${spec.sheetIndex}.xml`;
    const sheetFile = zip.file(sheetPath);
    if (!sheetFile) throw new Error(`xlsx is missing ${sheetPath}`);
    let sheetXml = await sheetFile.async("string");
    if (!sheetXml.includes('<drawing ')) {
      sheetXml = sheetXml.replace("</worksheet>", `<drawing r:id="${relId}"/></worksheet>`);
      zip.file(sheetPath, sheetXml);
    }
  }

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
