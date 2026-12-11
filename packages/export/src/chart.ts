import JSZip from "jszip";
import type { Buffer } from "node:buffer";

export interface ChartSeries {
  /** Display name, also used as the header-cell cache. */
  name: string;
  /** Row holding the series label. */
  headerRow: number;
  /** Column holding the series label, e.g. "E". */
  headerColumn: string;
  firstRow: number;
  lastRow: number;
  /** Column holding numeric values, e.g. "E". */
  valueColumn: string;
  /** Column holding category labels. Defaults to "A". */
  categoryColumn?: string;
  categories: string[];
  values: number[];
}

export interface ChartSpec {
  /** 1-based worksheet index (sheet1.xml, sheet2.xml, ...). */
  sheetIndex: number;
  sheetName: string;
  title: string;
  series: ChartSeries[];
  /** Zero-based anchor column; defaults to J (9). */
  anchorCol?: number;
  /** Zero-based anchor row; defaults to the first series row minus one. */
  anchorRow?: number;
  xTitle?: string;
  yTitle?: string;
  varyColors?: boolean;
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

function textBody(text: string): string {
  return `<c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${xmlEscape(text)}</a:t></a:r></a:p></c:rich></c:tx>`;
}

function seriesXml(series: ChartSeries, index: number, ref: string): string {
  const count = series.values.length;
  const categoryColumn = series.categoryColumn ?? "A";
  const catPoints = series.categories
    .map((category, point) => `<c:pt idx="${point}"><c:v>${xmlEscape(category)}</c:v></c:pt>`)
    .join("");
  const valPoints = series.values
    .map((value, point) => {
      const safe = Number.isFinite(value) ? value : 0;
      return `<c:pt idx="${point}"><c:v>${safe}</c:v></c:pt>`;
    })
    .join("");
  return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>
<c:tx><c:strRef><c:f>${xmlEscape(ref)}!$${series.headerColumn}$${series.headerRow}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xmlEscape(series.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>
<c:cat><c:strRef><c:f>${xmlEscape(ref)}!$${categoryColumn}$${series.firstRow}:$${categoryColumn}$${series.lastRow}</c:f><c:strCache><c:ptCount val="${count}"/>${catPoints}</c:strCache></c:strRef></c:cat>
<c:val><c:numRef><c:f>${xmlEscape(ref)}!$${series.valueColumn}$${series.firstRow}:$${series.valueColumn}$${series.lastRow}</c:f><c:numCache><c:formatCode>0</c:formatCode><c:ptCount val="${count}"/>${valPoints}</c:numCache></c:numRef></c:val>
</c:ser>`;
}

function axisTitle(text: string | undefined): string {
  return text ? `<c:title>${textBody(text)}<c:overlay val="0"/></c:title>` : "";
}

function chartXml(spec: ChartSpec): string {
  const ref = sheetRef(spec.sheetName);
  const series = spec.series.map((item, index) => seriesXml(item, index, ref)).join("");
  const legend =
    spec.series.length > 1
      ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>'
      : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:roundedCorners val="0"/>
<c:chart>
<c:title>${textBody(spec.title)}<c:overlay val="0"/></c:title>
<c:autoTitleDeleted val="0"/>
<c:plotArea><c:layout/>
<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="${spec.varyColors ? 1 : 0}"/>
${series}
<c:gapWidth val="60"/><c:axId val="500001"/><c:axId val="500002"/>
</c:barChart>
<c:catAx><c:axId val="500001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>${axisTitle(spec.xTitle)}<c:crossAx val="500002"/></c:catAx>
<c:valAx><c:axId val="500002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>${axisTitle(spec.yTitle)}<c:numFmt formatCode="0" sourceLinked="0"/><c:crossAx val="500001"/></c:valAx>
</c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/>
</c:chart>
</c:chartSpace>`;
}

function anchorXml(spec: ChartSpec, chartPart: number, anchorIndex: number): string {
  const firstRow = spec.series[0]?.firstRow ?? 1;
  const anchorRow = Math.max(0, spec.anchorRow ?? firstRow - 1);
  const fromCol = Math.max(0, spec.anchorCol ?? 9);
  const toCol = fromCol + 10;
  return `<xdr:twoCellAnchor>
<xdr:from><xdr:col>${fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${anchorRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
<xdr:to><xdr:col>${toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${anchorRow + 18}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
<xdr:graphicFrame macro="">
<xdr:nvGraphicFramePr><xdr:cNvPr id="${anchorIndex + 1}" name="Chart ${chartPart}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId${anchorIndex + 1}"/></a:graphicData></a:graphic>
</xdr:graphicFrame>
<xdr:clientData/>
</xdr:twoCellAnchor>`;
}

function drawingXml(charts: Array<{ spec: ChartSpec; chartPart: number }>): string {
  const anchors = charts.map((chart, index) => anchorXml(chart.spec, chart.chartPart, index)).join("\n");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
${anchors}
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
 * native chart parts and one drawing part per worksheet are added. A worksheet
 * references exactly one drawing, so charts sharing a sheet share an anchor
 * document.
 */
/**
 * Converts ExcelJS-generated external-style `#Sheet!Cell` hyperlinks into
 * spec-compliant OOXML internal worksheet links (`location="Sheet!Cell"` without `r:id`).
 */
async function fixInternalHyperlinks(zip: JSZip): Promise<void> {
  const sheetFiles = Object.keys(zip.files).filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  for (const sheetPath of sheetFiles) {
    const file = zip.file(sheetPath);
    if (!file) continue;
    const xml = await file.async("string");
    if (!xml.includes("location=\"#")) continue;

    const removedRelIds = new Set<string>();
    const updatedXml = xml.replace(
      /<hyperlink\s+([^>]*?)\/>/g,
      (full, attrs: string) => {
        const locMatch = attrs.match(/location="#([^"]*)"/);
        if (!locMatch) return full;
        const ridMatch = attrs.match(/r:id="([^"]*)"/);
        if (ridMatch) removedRelIds.add(ridMatch[1]);
        const cleaned = attrs
          .replace(/\s*r:id="[^"]*"/g, "")
          .replace(/location="#([^"]*)"/, `location="$1"`)
          .trim();
        return `<hyperlink ${cleaned}/>`;
      },
    );
    zip.file(sheetPath, updatedXml);

    if (removedRelIds.size > 0) {
      const sheetName = sheetPath.split("/").pop()!;
      const relsPath = `xl/worksheets/_rels/${sheetName}.rels`;
      const relsFile = zip.file(relsPath);
      if (relsFile) {
        let relsXml = await relsFile.async("string");
        for (const rid of removedRelIds) {
          relsXml = relsXml.replace(new RegExp(`<Relationship\\s+Id="${rid}"[^>]*/>`, "g"), "");
        }
        if (/<Relationships[^>]*>\s*<\/Relationships>/.test(relsXml)) {
          zip.remove(relsPath);
        } else {
          zip.file(relsPath, relsXml);
        }
      }
    }
  }
}

/**
 * Injects native OOXML column charts into an ExcelJS-generated `.xlsx` buffer.
 * Also fixes internal `#Sheet!Cell` hyperlinks so Excel & LibreOffice navigate
 * directly to the target sheet without treating them as external URLs.
 */
export async function injectCharts(buffer: Buffer, specs: ChartSpec[]): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  if (specs.length === 0) {
    await fixInternalHyperlinks(zip);
    return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  }

  const contentTypesFile = zip.file("[Content_Types].xml");
  if (!contentTypesFile) throw new Error("xlsx is missing [Content_Types].xml");
  let contentTypes = await contentTypesFile.async("string");

  const groups = new Map<number, Array<{ spec: ChartSpec; chartPart: number }>>();
  specs.forEach((spec, index) => {
    const chartPart = index + 1;
    const group = groups.get(spec.sheetIndex) ?? [];
    group.push({ spec, chartPart });
    groups.set(spec.sheetIndex, group);
  });

  const additions: string[] = [];
  specs.forEach((_, index) => {
    additions.push(
      `<Override PartName="/xl/charts/chart${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
    );
  });
  [...groups.keys()].forEach((_, index) => {
    additions.push(
      `<Override PartName="/xl/drawings/drawing${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
    );
  });
  contentTypes = contentTypes.replace("</Types>", `${additions.join("")}</Types>`);
  zip.file("[Content_Types].xml", contentTypes);

  specs.forEach((spec, index) => {
    zip.file(`xl/charts/chart${index + 1}.xml`, chartXml(spec));
  });

  let drawingPart = 0;
  for (const [sheetIndex, charts] of groups) {
    drawingPart += 1;
    zip.file(`xl/drawings/drawing${drawingPart}.xml`, drawingXml(charts));
    zip.file(
      `xl/drawings/_rels/drawing${drawingPart}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${charts
        .map(
          (chart, index) =>
            `<Relationship Id="rId${index + 1}" Type="${CHART_REL}" Target="../charts/chart${chart.chartPart}.xml"/>`,
        )
        .join("")}</Relationships>`,
    );

    const relsPath = `xl/worksheets/_rels/sheet${sheetIndex}.xml.rels`;
    const existing = zip.file(relsPath);
    let rels: string;
    if (existing) {
      rels = await existing.async("string");
    } else {
      rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    }
    const relId = nextRelationshipId(rels);
    rels = addRelationship(rels, relId, DRAWING_REL, `../drawings/drawing${drawingPart}.xml`);
    zip.file(relsPath, rels);

    const sheetPath = `xl/worksheets/sheet${sheetIndex}.xml`;
    const sheetFile = zip.file(sheetPath);
    if (!sheetFile) throw new Error(`xlsx is missing ${sheetPath}`);
    let sheetXml = await sheetFile.async("string");
    if (!sheetXml.includes("<drawing ")) {
      const drawingTag = `<drawing r:id="${relId}"/>`;
      const beforeTag = sheetXml.includes("<tableParts")
        ? "<tableParts"
        : sheetXml.includes("<extLst")
          ? "<extLst"
          : "</worksheet>";
      sheetXml = sheetXml.replace(beforeTag, `${drawingTag}${beforeTag}`);
      zip.file(sheetPath, sheetXml);
    }
  }

  await fixInternalHyperlinks(zip);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
