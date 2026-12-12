import { many, one, withTransaction } from "../../shared/db.js";
import { badRequest, conflict, notFound } from "../../shared/errors.js";
import type { DatasetSnapshot } from "../environments/environments.service.js";

export const DATA_SHEET_LIMITS = {
  nameLength: 120,
  columns: 200,
  rows: 10_000,
  bytes: 5 * 1024 * 1024,
} as const;

export type DataSheetCell = string | number | boolean | null;
export type DataSheetRowData = Record<string, DataSheetCell>;

export interface DataSheetRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  columns: unknown;
  rows: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface DataSheetSummaryRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  columns: unknown;
  row_count: number;
  created_at: Date;
  updated_at: Date;
}

export interface DataSheetSummary {
  id: string;
  projectId: string;
  name: string;
  description: string;
  columns: string[];
  rowCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DataSheetDto extends DataSheetSummary {
  rows: DataSheetRowData[];
}

export interface DataSheetPatch {
  name?: string;
  description?: string;
  columns?: string[];
  rows?: DataSheetRowData[];
}

export interface DataSheetInput {
  name: string;
  description?: string;
  columns: string[];
  rows: DataSheetRowData[];
}

export interface ParsedCsv {
  columns: string[];
  rows: DataSheetRowData[];
}

function parseJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isRowObject(row: unknown): row is DataSheetRowData {
  return Boolean(row) && typeof row === "object" && !Array.isArray(row);
}

function asColumns(value: unknown): string[] {
  const columns = parseJsonValue(value);
  return Array.isArray(columns) ? columns.filter((column): column is string => typeof column === "string") : [];
}

function asRows(value: unknown): DataSheetRowData[] {
  const rows = parseJsonValue(value);
  return Array.isArray(rows) ? rows.filter(isRowObject) : [];
}

/** Normalize and validate the persisted shape of a sheet. */
export function normalizeSheetData(columnsInput: unknown, rowsInput: unknown): ParsedCsv {
  if (!Array.isArray(columnsInput)) throw badRequest("columns must be an array");
  if (columnsInput.length < 1 || columnsInput.length > DATA_SHEET_LIMITS.columns) {
    throw badRequest(`columns must contain between 1 and ${DATA_SHEET_LIMITS.columns} entries`);
  }
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of columnsInput.entries()) {
    if (typeof raw !== "string") throw badRequest(`columns[${index}] must be a string`);
    const column = raw.trim();
    if (column.length === 0) throw badRequest(`columns[${index}] must not be empty`);
    if (seen.has(column)) throw badRequest(`Duplicate column "${column}"`);
    seen.add(column);
    columns.push(column);
  }

  if (!Array.isArray(rowsInput)) throw badRequest("rows must be an array");
  if (rowsInput.length > DATA_SHEET_LIMITS.rows) {
    throw badRequest(`rows must contain at most ${DATA_SHEET_LIMITS.rows} entries`);
  }
  const rows: DataSheetRowData[] = [];
  for (const [index, raw] of rowsInput.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw badRequest(`rows[${index}] must be an object`);
    }
    const row: DataSheetRowData = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!seen.has(key)) throw badRequest(`rows[${index}] contains unknown column "${key}"`);
      if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw badRequest(`rows[${index}].${key} must be a string, number, boolean or null`);
      }
      row[key] = value;
    }
    rows.push(row);
  }

  const bytes = Buffer.byteLength(JSON.stringify({ columns, rows }), "utf8");
  if (bytes > DATA_SHEET_LIMITS.bytes) {
    throw badRequest(`Data sheet must be at most ${DATA_SHEET_LIMITS.bytes} bytes of JSON`);
  }
  return { columns, rows };
}

/** Validate a full create/patch payload. */
export function validateDataSheetInput(input: DataSheetInput): DataSheetInput {
  const name = input.name.trim();
  if (name.length < 1 || name.length > DATA_SHEET_LIMITS.nameLength) {
    throw badRequest(`name must be between 1 and ${DATA_SHEET_LIMITS.nameLength} characters`);
  }
  if (input.description !== undefined && typeof input.description !== "string") {
    throw badRequest("description must be a string");
  }
  const { columns, rows } = normalizeSheetData(input.columns, input.rows);
  return { name, description: input.description?.trim() ?? "", columns, rows };
}

export function dataSheetToSummary(row: DataSheetSummaryRow): DataSheetSummary {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    columns: asColumns(row.columns),
    rowCount: Number(row.row_count) || 0,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function dataSheetToDto(row: DataSheetRow): DataSheetDto {
  const columns = asColumns(row.columns);
  const rows = asRows(row.rows);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    columns,
    rowCount: rows.length,
    rows,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "23505";
}

function duplicateName(name: string): never {
  throw conflict(`A data sheet named "${name}" already exists`);
}

export async function listDataSheets(projectId: string): Promise<DataSheetSummary[]> {
  const rows = await many<DataSheetSummaryRow>(
    `select id, project_id, name, description, columns, jsonb_array_length(rows) as row_count,
            created_at, updated_at
     from data_sheets
     where project_id = $1
     order by name asc`,
    [projectId],
  );
  return rows.map(dataSheetToSummary);
}

export async function getDataSheetRow(projectId: string, id: string): Promise<DataSheetRow> {
  const row = await one<DataSheetRow>(
    "select * from data_sheets where id = $1 and project_id = $2",
    [id, projectId],
  );
  if (!row) throw notFound("Data sheet not found");
  return row;
}

export async function getDataSheet(projectId: string, id: string): Promise<DataSheetDto> {
  return dataSheetToDto(await getDataSheetRow(projectId, id));
}

export async function createDataSheet(
  projectId: string,
  userId: string | null,
  input: DataSheetInput,
): Promise<DataSheetDto> {
  const value = validateDataSheetInput(input);
  try {
    const row = await one<DataSheetRow>(
      `insert into data_sheets (project_id, name, description, columns, rows, created_by)
       values ($1,$2,$3,$4,$5,$6) returning *`,
      [
        projectId,
        value.name,
        value.description ?? "",
        JSON.stringify(value.columns),
        JSON.stringify(value.rows),
        userId,
      ],
    );
    if (!row) throw new Error("Failed to create data sheet");
    return dataSheetToDto(row);
  } catch (error) {
    if (isUniqueViolation(error)) duplicateName(value.name);
    throw error;
  }
}

export async function updateDataSheet(
  projectId: string,
  id: string,
  patch: DataSheetPatch,
): Promise<DataSheetDto> {
  return withTransaction(async (client) => {
    const existing = await one<DataSheetRow>(
      "select * from data_sheets where id = $1 and project_id = $2 for update",
      [id, projectId],
      client,
    );
    if (!existing) throw notFound("Data sheet not found");
    const value = validateDataSheetInput({
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      columns: patch.columns ?? asColumns(existing.columns),
      rows: patch.rows ?? asRows(existing.rows),
    });
    try {
      const row = await one<DataSheetRow>(
        `update data_sheets
         set name = $3, description = $4, columns = $5, rows = $6, updated_at = now()
         where id = $1 and project_id = $2
         returning *`,
        [
          id,
          projectId,
          value.name,
          value.description ?? "",
          JSON.stringify(value.columns),
          JSON.stringify(value.rows),
        ],
        client,
      );
      if (!row) throw notFound("Data sheet not found");
      return dataSheetToDto(row);
    } catch (error) {
      if (isUniqueViolation(error)) duplicateName(value.name);
      throw error;
    }
  });
}

export async function deleteDataSheet(projectId: string, id: string): Promise<void> {
  const row = await one(
    "delete from data_sheets where id = $1 and project_id = $2 returning id",
    [id, projectId],
  );
  if (!row) throw notFound("Data sheet not found");
}

/* --------------------------------- CSV ---------------------------------- */

/** RFC4180 field escaping. */
export function escapeCsvValue(value: DataSheetCell | undefined): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function sheetToCsv(columns: string[], rows: DataSheetRowData[]): string {
  const lines = [columns.map((column) => escapeCsvValue(column)).join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => escapeCsvValue(row[column])).join(","));
  }
  return lines.join("\n");
}

/** RFC4180 parser: quoted fields, doubled quotes and embedded newlines. */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let index = 0;

  function endField() {
    row.push(field);
    field = "";
  }

  function endRow() {
    endField();
    // Blank physical lines are ignored; a row of empty cells is kept.
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  }

  while (index < source.length) {
    const char = source[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
        } else {
          inQuotes = false;
          index += 1;
        }
      } else {
        field += char;
        index += 1;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      index += 1;
    } else if (char === ",") {
      endField();
      index += 1;
    } else if (char === "\r") {
      index += source[index + 1] === "\n" ? 2 : 1;
      endRow();
    } else if (char === "\n") {
      index += 1;
      endRow();
    } else {
      field += char;
      index += 1;
    }
  }
  if (inQuotes) throw badRequest("CSV contains an unterminated quoted field");
  if (field.length > 0 || row.length > 0) endRow();
  return rows;
}

/** Parse an uploaded CSV document into columns and row objects. */
export function importCsv(csv: string): ParsedCsv {
  if (typeof csv !== "string") throw badRequest("csv must be a string");
  if (Buffer.byteLength(csv, "utf8") > DATA_SHEET_LIMITS.bytes) {
    throw badRequest(`CSV must be at most ${DATA_SHEET_LIMITS.bytes} bytes`);
  }
  const matrix = parseCsv(csv);
  if (matrix.length === 0) throw badRequest("CSV is empty");
  const columns = matrix[0]!.map((column) => column.trim());
  if (columns.every((column) => column.length === 0)) throw badRequest("CSV header row is empty");
  const rows: DataSheetRowData[] = [];
  for (const [offset, cells] of matrix.slice(1).entries()) {
    if (cells.length > columns.length) {
      throw badRequest(`CSV row ${offset + 2} has more cells than the header`);
    }
    const row: DataSheetRowData = {};
    for (const [columnIndex, column] of columns.entries()) {
      const value = cells[columnIndex] ?? "";
      row[column] = value === "" ? null : value;
    }
    rows.push(row);
  }
  const normalized = normalizeSheetData(columns, rows);
  return normalized;
}

/** Append every project sheet as a run dataset unless the environment owns the name. */
export async function loadDataSheetDatasets(projectId: string): Promise<DatasetSnapshot[]> {
  const rows = await many<DataSheetRow>(
    `select id, project_id, name, description, columns, rows, created_at, updated_at
     from data_sheets
     where project_id = $1
     order by name asc`,
    [projectId],
  );
  return rows.map((row) => ({
    name: row.name,
    filename: `${row.name}.csv`,
    content: sheetToCsv(asColumns(row.columns), asRows(row.rows)),
  }));
}
