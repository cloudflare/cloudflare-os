import type {
  GoogleSpreadsheetReadSession, SheetBorder, SheetColor, SheetNumberFormat, SpreadsheetSheetInfo,
} from "./sheets-read-types";
export type * from "./sheets-read-types";

/**
 * A value to enter in a cell. A string starting with `=` is a formula; any other string is text
 * exactly as given, never read as a number or date. `null` clears the cell; an empty string is
 * refused in its favour, as is a number that is not finite.
 *
 * To enter a date or time, write its serial number into a cell formatted as a date or time, as a
 * `formatCells` change setting `numberFormat: { type: "DATE" }` (or `"TIME"` or `"DATE_TIME"`)
 * formats it. Text such as `"2026-10-12"` stays text, and `=DATE(2026, 10, 12)` works too.
 * `"raw"` reads show dates and times as serial numbers.
 *
 * Text starting with `=` cannot be entered as text, and `"formula"` reads show such text exactly as
 * they show a formula. So reading a cell back and writing it again can turn its text into a
 * formula, which may then need approval.
 */
export type SheetCellInput = string | number | boolean | null;

/**
 * Formatting to set on every cell of a range, as `SheetCellFormat` names it. A field given is set,
 * `null` resets it to the default, and a field left out is kept. At least one field is given.
 */
export type SheetFormatChange = {
  bold?: boolean | null;
  italic?: boolean | null;
  underline?: boolean | null;
  strikethrough?: boolean | null;
  /** Font size in points: an integer from 1 to 400. */
  fontSize?: number | null;
  textColor?: SheetColor | null;
  /** Background colour. */
  fillColor?: SheetColor | null;
  /**
   * How numbers, dates and times display. A pattern holds 1 to 200 characters and no control
   * characters; leave it out for the type's default.
   */
  numberFormat?: SheetNumberFormat | null;
  horizontalAlignment?: "LEFT" | "CENTER" | "RIGHT" | null;
  verticalAlignment?: "TOP" | "MIDDLE" | "BOTTOM" | null;
  /** Whether text too long for a cell overflows into empty neighbours, wraps, or is cut off. */
  wrap?: "OVERFLOW" | "WRAP" | "CLIP" | null;
  /** Borders to draw, or with `null` remove. At least one is given. */
  borders?: {
    /** Along the range's top edge. */
    top?: SheetBorder | null;
    /** Along the range's bottom edge. */
    bottom?: SheetBorder | null;
    /** Along the range's left edge. */
    left?: SheetBorder | null;
    /** Along the range's right edge. */
    right?: SheetBorder | null;
    /** Between each two rows of the range. */
    innerHorizontal?: SheetBorder | null;
    /** Between each two columns of the range. */
    innerVertical?: SheetBorder | null;
  };
};

/**
 * One change to a spreadsheet's cells, rows, columns or sheets. A change to a sheet or its rows or
 * columns names the sheet in `sheet` by its title, as `getSpreadsheet()` lists it (unquoted),
 * including a title an earlier change in the batch gives a sheet.
 */
export type SheetChange =
  /** Enter values in every cell of a range. */
  | {
      op: "writeCells";
      /** A bounded A1 range that names its sheet, such as `'Sales 2026'!A1:C3`. */
      range: string;
      /** One array per row of the range, each with one value per column: exactly its shape. */
      values: SheetCellInput[][];
    }
  /** Clear the contents of every cell of a range, keeping their formatting. */
  | {
      op: "clearRange";
      /** A bounded A1 range that names its sheet, such as `'Sales 2026'!A1:C3`. */
      range: string;
    }
  /** Format every cell of a range, keeping its contents. */
  | {
      op: "formatCells";
      /** A bounded A1 range that names its sheet, such as `'Sales 2026'!A1:C3`. */
      range: string;
      /** What to set or reset. */
      format: SheetFormatChange;
    }
  /**
   * Merge a range's cells into one, or each of its rows or columns into one, as `readFormats()`
   * lists merges. Each merged cell shows the value of its top-left cell, and Google clears the
   * others and gives them its formatting, which unmerging does not undo. A merged cell is written
   * through its top-left cell: a value written into another cell it covers is refused. The range may
   * hold whole merges, which the new ones replace, but not part of one, nor cross the line between a
   * sheet's frozen rows or columns and the rest.
   */
  | {
      op: "mergeCells";
      /** A bounded A1 range that names its sheet, such as `'Sales 2026'!A1:C3`. */
      range: string;
      /** `ALL`, the default, merges the whole range; `ROWS` each of its rows; `COLUMNS` each column. */
      merge?: "ALL" | "ROWS" | "COLUMNS";
    }
  /**
   * Unmerge every merged cell within a range, which keeps its value in its top-left cell. The range
   * may not hold part of a merged cell.
   */
  | {
      op: "unmergeCells";
      /** A bounded A1 range that names its sheet, such as `'Sales 2026'!A1:C3`. */
      range: string;
    }
  /** Add an empty sheet. */
  | {
      op: "addSheet";
      /** Its title: 1 to 100 characters, and no other sheet's, ignoring case. */
      title: string;
      /** Its 0-based position among all sheets, hidden ones included. Last by default. */
      index?: number;
      /** Its number of rows: 1,000 by default, as in Google Sheets. */
      rowCount?: number;
      /** Its number of columns: 26 by default, as in Google Sheets. */
      columnCount?: number;
    }
  /** Give a sheet another title. */
  | {
      op: "renameSheet";
      /** The sheet renamed. */
      sheet: string;
      /** The new title: 1 to 100 characters, and no other sheet's, ignoring case. */
      title: string;
    }
  /** Copy a sheet and its contents, the changes queued to it included. */
  | {
      op: "duplicateSheet";
      /** The sheet copied. */
      sheet: string;
      /** The copy's title: `Copy of <title>` by default. */
      title?: string;
      /**
       * The copy's 0-based position among all sheets, hidden ones included. Right after the sheet
       * copied by default.
       */
      index?: number;
    }
  /**
   * Delete a sheet and everything on it. The spreadsheet's last visible sheet cannot be deleted,
   * nor, here, a sheet of more than 50,000 cells: delete that one in Google Sheets.
   */
  | {
      op: "deleteSheet";
      /** The sheet deleted. */
      sheet: string;
    }
  /** Insert empty rows, formatted as the row before them (before row 1, as the row after). */
  | {
      op: "insertRows";
      /** The sheet the rows are inserted in. */
      sheet: string;
      /** The 1-based row the new rows go before; the sheet's row count plus 1 adds them at the end. */
      at: number;
      /** How many rows: 1 to 1,000, 1 by default. */
      count?: number;
    }
  /** Delete rows and their contents. A sheet keeps at least one row. */
  | {
      op: "deleteRows";
      /** The sheet the rows are deleted from. */
      sheet: string;
      /** The 1-based first row deleted. */
      at: number;
      /** How many rows, 1 by default. */
      count?: number;
    }
  /** Insert empty columns, formatted as the column before them (before column A, as the column after). */
  | {
      op: "insertColumns";
      /** The sheet the columns are inserted in. */
      sheet: string;
      /**
       * The letters of the column the new columns go before, such as `"C"`; those of the column
       * after the last add them at the end.
       */
      at: string;
      /** How many columns: 1 to 1,000, 1 by default. */
      count?: number;
    }
  /** Delete columns and their contents. A sheet keeps at least one column. */
  | {
      op: "deleteColumns";
      /** The sheet the columns are deleted from. */
      sheet: string;
      /** The letters of the first column deleted, such as `"C"`. */
      at: string;
      /** How many columns, 1 by default. */
      count?: number;
    }
  /** Set the height of rows, as `readFormats()` reads it. */
  | {
      op: "resizeRows";
      /** The sheet the rows are on. */
      sheet: string;
      /** The 1-based first row resized. */
      at: number;
      /** How many rows: 1 to 10,000, 1 by default. */
      count?: number;
      /** The height in pixels: a whole number from 1 to 10,000. Google's default is 21. */
      height: number;
    }
  /** Set the width of columns, as `readFormats()` reads it. */
  | {
      op: "resizeColumns";
      /** The sheet the columns are on. */
      sheet: string;
      /** The letters of the first column resized, such as `"C"`. */
      at: string;
      /** How many columns: 1 to 10,000, 1 by default. */
      count?: number;
      /** The width in pixels: a whole number from 1 to 10,000. Google's default is 100. */
      width: number;
    }
  /**
   * Freeze a sheet's leading rows or columns, so they stay in view as it scrolls, as
   * `getSpreadsheet()` lists them. A count left out is kept, and 0 unfreezes. A sheet keeps at least
   * one row and one column unfrozen, and the frozen lines may not end inside a merge.
   */
  | {
      op: "freeze";
      /** The sheet frozen. */
      sheet: string;
      /** How many leading rows to freeze. */
      rows?: number;
      /** How many leading columns to freeze. */
      columns?: number;
    };

/** One `updateSpreadsheet()` batch that Google Sheets has not saved yet. */
export type SpreadsheetPendingChange = {
  /** Names the change among those pending. */
  id: number;
  /**
   * Set when the spreadsheet no longer fits the change, as `queuedChangeConflict` says of the
   * first such: it cannot be saved, and no read shows it.
   */
  stale?: true;
  type: "updateSpreadsheet";
  /**
   * The batch's changes to the sheet asked about, in order, as `updateSpreadsheet()` takes them.
   * Each names its sheet by the title it had when the batch was made, and holds its formulas as
   * Google tidies them.
   */
  changes: SheetChange[];
};

/** Cells of a sheet that a pending change touches, placed as the pending changes leave them. */
export type SpreadsheetChangedArea = {
  /** The `id` of the pending change. */
  change: number;
  /** What the change does there. */
  op: "writeCells" | "clearRange" | "formatCells" | "mergeCells" | "unmergeCells" | "insertRows"
    | "insertColumns" | "deleteRows" | "deleteColumns" | "resizeRows" | "resizeColumns" | "freeze";
  /**
   * The cells written, cleared, formatted, merged or unmerged, or the rows or columns inserted or
   * resized, in A1 notation with no sheet, such as `B3:D9`. Of deleted rows or columns, the row or
   * column now standing where they stood. Of a freeze, the leading rows or the columns that the
   * pending changes bring into those kept in view, or let go of.
   */
  range: string;
  /** How many rows or columns were deleted there. */
  count?: number;
  /** Set when the rows or columns deleted were the sheet's last, so they stood after `range`. */
  after?: true;
  /** The height the rows of `range` are resized to, or the width its columns are, in pixels. */
  size?: number;
  /** Of formatted cells: the fields of `SheetFormatChange` the change set on them. */
  fields?: (keyof SheetFormatChange)[];
  /**
   * Of a freeze: how many leading rows or columns of the sheet as the pending changes leave it
   * are kept in view. `after` is how many are, the sheet's `frozenRowCount` or `frozenColumnCount`
   * among `sheets.pending`, where the freeze line stands. `before` is how many there would be had
   * no pending change frozen or unfrozen any, never every one the sheet has; for a sheet a pending
   * change copies, had none since it was copied, whatever was frozen on its original by then.
   * `range` holds the lines between the two. The rows have one such area at most and the columns
   * one, on the last change that changed how many are kept in view: an earlier one has none.
   */
  frozen?: { axis: "rows" | "columns"; before: number; after: number };
};

/** What `getPendingChanges()` returns for one sheet. */
export type SpreadsheetPendingChanges = {
  /** The pending changes that touch the sheet, oldest first: the order they are saved in. */
  changes: SpreadsheetPendingChange[];
  /**
   * Where on the sheet those changes show, oldest first. A change that no longer shows anywhere,
   * such as one to rows a later change deletes, has none; neither has one that changes nothing
   * to see, such as a freeze of the rows already frozen, nor a stale one.
   */
  areas: SpreadsheetChangedArea[];
  /**
   * The spreadsheet's sheets as Google Sheets has them saved, and as `getSpreadsheet()` lists
   * them. A sheet in both has the same `id` in both. `readDrawing()` adds the leading rows and
   * columns a sheet of `pending` keeps in view to a range, and `touched` is set on each one a
   * pending change that is not stale touches.
   */
  sheets: {
    saved: SpreadsheetSheetInfo[];
    pending: (SpreadsheetSheetInfo & { touched?: true })[];
  };
};

/**
 * Read/write access to one Google spreadsheet: one bound directly, or one a Google Drive binding
 * with read and write access opened.
 *
 * Changes are queued for the user's approval, and reads show them as entered until they are
 * decided. A queued change that no longer applies, because the spreadsheet was edited elsewhere,
 * fails when approved, and reads report it in `queuedChangeConflict`. Opened from a Drive binding,
 * the spreadsheet is checked to be still in the binding's reach, and editable by its account, both
 * when a change is queued and when it is approved.
 *
 * The comments of a spreadsheet bound directly are not part of its binding: a Google Drive binding
 * that reaches the same file reads them, and writes them when it has read and write access. For
 * this file alone, request the resource URL `https://drive.google.com/file/d/<id>/view`, where
 * `<id>` is the `id` that `getSpreadsheet()` returns: as it is to read the comments, or with
 * `?access=write` added to write them too.
 */
export interface GoogleSpreadsheetSession extends GoogleSpreadsheetReadSession {
  /**
   * Queue changes as one approval, applied in order, together or not at all. Each change acts on
   * the spreadsheet as the changes before it leave it. Every change names its sheet by title, as a
   * range does, including a title an earlier change gives a sheet it adds or renames. Rows and
   * columns, in ranges too, are numbered as earlier changes that insert or delete some leave them:
   * to delete rows 3 and 7, delete row 7 first (or delete row 3, then row 6).
   *
   * The user may let a batch apply without asking unless it has a formula calling a function other
   * than common built-ins that compute only from the spreadsheet (arithmetic, logic, statistics,
   * text, dates, lookups and arrays; not `HYPERLINK`, `LET`, `LAMBDA`, nor any of the
   * spreadsheet's named functions), or naming anything but cells, called functions, `TRUE` and
   * `FALSE`, such as a named range; such a batch waits for approval.
   * Formulas calling `IMPORTRANGE`, which reads another spreadsheet, or `IMPORTDATA`, `IMPORTHTML`,
   * `IMPORTXML`, `IMPORTFEED` or `IMAGE`, which make Google fetch a URL, are refused.
   *
   * A batch makes at most 50 changes, a change addresses at most 10,000 cells and a batch 20,000,
   * and a cell holds at most 50,000 characters. A batch may overwrite or delete at most 50,000
   * cells that are already there. The batch as queued, values included, must also fit in 100 KiB,
   * about 50,000 characters of text in all. Changes writing or formatting outside a sheet's grid,
   * or in a range the connected account may not edit, are refused, queuing nothing, as is any
   * change to the rows, columns or tab of a sheet holding a range the account may not edit, but
   * for resizing rows or columns outside that range and freezing lines. A batch
   * may also be refused while many changes are queued, and a read or a batch while changes to rows,
   * columns or sheets are; approve or reject them first.
   *
   * Reads show queued changes as entered: formula reads show a queued formula as its text, and raw
   * reads show queued literal values. A queued formula's result, and in formatted reads a queued
   * number or boolean, read `null` and are listed in `pendingCells` until the change applies.
   * Formulas elsewhere keep showing their saved results. Google tidies the references in a
   * formula, upper-casing columns and quoting sheet titles its own way; the formula is shown
   * already tidied.
   *
   * Queued changes to rows, columns and sheets show in reads too: `getSpreadsheet()` lists the
   * sheets as they leave them, cells read where those changes move them, and cells of inserted rows,
   * columns and added sheets read blank. Formulas read as Google rewrites them. A saved formula's
   * result reads `null` and is listed in `pendingCells` whenever the queued changes may alter it.
   * Cells Google fills with nothing entered in them, such as an array formula's results, a `QUERY`
   * or `FILTER` result or a pivot table, read `null` and are listed in `pendingCells` too.
   *
   * Queued formatting shows in `readFormats()`, merged over what each cell has; a border along a
   * range's outer edge also removes the facing border of the cell beside it, as Google does. The
   * formatting of inserted rows and columns reads `null` and is listed in `pendingCells`, as Google
   * decides it. In formatted reads, a cell whose number format a queued change sets or resets reads
   * `null` and is listed in `pendingCells`, unless a queued change leaves it empty, as does a value
   * queued on an inserted row or column, which takes the number format of the line before it.
   * Formatting is applied as queued, over any formatting a collaborator gives the cells in the
   * meantime.
   */
  updateSpreadsheet(changes: SheetChange[]): Promise<void>;

  /**
   * Return the changes made here that Google Sheets has not saved yet and that touch `sheet`,
   * with where on it they show, and the spreadsheet's sheets as saved and as those changes leave
   * them. `sheet` is a sheet's title as `getSpreadsheet()` lists it, or that of a saved sheet a
   * pending change deletes. A change is pending until Google Sheets has saved it, and reads
   * already show it.
   */
  getPendingChanges(sheet: string): Promise<SpreadsheetPendingChanges>;

  /**
   * Return the declarations of the reads that these types leave out, as TypeScript: those that
   * give what it takes to render the spreadsheet as Google draws it, `readDrawing()`.
   * Call it before writing or changing code that renders the spreadsheet.
   */
  getRenderingTypes(): Promise<string>;
}
