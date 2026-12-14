/** A value returned from a Google Sheets cell. */
export type SpreadsheetCellValue = string | number | boolean | null;

/** Metadata about one worksheet in the connected spreadsheet. */
export type SpreadsheetSheetInfo = {
  /** Stable numeric worksheet ID. */
  id: number;
  /** Worksheet title shown on its tab. */
  title: string;
  /** Zero-based worksheet position. */
  index: number;
  /** Number of rows currently allocated to the worksheet. */
  rowCount: number;
  /** Number of columns currently allocated to the worksheet. */
  columnCount: number;
  /** Whether the worksheet is hidden. */
  hidden?: boolean;
  /** How many of its leading rows are frozen, when any are. */
  frozenRowCount?: number;
  /** How many of its leading columns are frozen, when any are. */
  frozenColumnCount?: number;
};

/** Metadata about the connected spreadsheet. */
export type SpreadsheetInfo = {
  /** Stable Google spreadsheet ID. Empty until a spreadsheet made with createExternalResource is created. */
  id: string;
  /** Spreadsheet title. */
  title: string;
  /** Spreadsheet locale, such as `en_US`. */
  locale?: string;
  /** Spreadsheet time zone, such as `America/Los_Angeles`. */
  timeZone?: string;
  /** Worksheets in display order. */
  sheets: SpreadsheetSheetInfo[];
  /**
   * The first queued change that no longer applies. It and the changes queued after it are not
   * shown.
   */
  queuedChangeConflict?: string;
};

/** How values read from cells should be represented. */
export type SpreadsheetValueMode =
  /** Values formatted as they appear in Google Sheets. This is the default. */
  | "formatted"
  /** Underlying numbers, strings, and booleans. Dates and times are serial numbers. */
  | "raw"
  /** Formula text for formula cells and ordinary values for other cells. */
  | "formula";

/** Values read from one rectangular range. */
export type SpreadsheetRange = {
  /** Canonical A1 range returned by Google Sheets. */
  range: string;
  /** Rectangular rows of values. Blank cells are `null`. */
  values: SpreadsheetCellValue[][];
  /**
   * A1 names (no sheet, such as `B3`) of cells in this range whose value is not known until queued
   * changes apply, such as a queued formula's result. They read `null`.
   */
  pendingCells?: string[];
  /**
   * The first queued change that no longer applies. It and the changes queued after it are not
   * shown.
   */
  queuedChangeConflict?: string;
};

/**
 * A colour: `#rrggbb`, or one of the spreadsheet theme's colours by name: `TEXT`, `BACKGROUND`,
 * `ACCENT1` to `ACCENT6`, or `LINK`.
 */
export type SheetColor = string;

/** How a cell border is drawn. */
export type SheetBorderStyle =
  "SOLID" | "SOLID_MEDIUM" | "SOLID_THICK" | "DOTTED" | "DASHED" | "DOUBLE";

/** One edge of a cell's border. */
export type SheetBorder = {
  style: SheetBorderStyle;
  /** The border's colour. Absent means black. */
  color?: SheetColor;
};

/** How a cell displays a number, date or time. */
export type SheetNumberFormat = {
  type: "TEXT" | "NUMBER" | "PERCENT" | "CURRENCY" | "DATE" | "TIME" | "DATE_TIME" | "SCIENTIFIC";
  /**
   * A pattern in Google Sheets' number format syntax, such as `"$"#,##0.00` or `yyyy-mm-dd`.
   * Absent means the type's default for the spreadsheet's locale.
   */
  pattern?: string;
};

/**
 * The formatting set on a cell itself. An absent field is the default. A theme colour reads as its
 * name, and any other colour as `#rrggbb`.
 */
export type SheetCellFormat = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  /** Font size in points. */
  fontSize?: number;
  textColor?: SheetColor;
  /** Background colour. */
  fillColor?: SheetColor;
  numberFormat?: SheetNumberFormat;
  horizontalAlignment?: "LEFT" | "CENTER" | "RIGHT";
  verticalAlignment?: "TOP" | "MIDDLE" | "BOTTOM";
  /** Whether text too long for the cell overflows into empty neighbours, wraps, or is cut off. */
  wrap?: "OVERFLOW" | "WRAP" | "CLIP";
  borders?: { top?: SheetBorder; bottom?: SheetBorder; left?: SheetBorder; right?: SheetBorder };
};

/** The formatting of one rectangular range. */
export type SpreadsheetFormats = {
  /** Canonical A1 range read, such as `Sales!A1:C3`. */
  range: string;
  /** Rectangular rows of formats. A cell with no formatting set is `null`. */
  formats: (SheetCellFormat | null)[][];
  /**
   * The merged cells that overlap the range, each as its whole A1 range with no sheet, such as
   * `B2:C3`, which can reach past the range read, in reading order: by first row, then first
   * column. A merge shows its top-left cell's value and formatting. Absent when none does.
   */
  merges?: string[];
  /**
   * The height of each row of the range, in pixels: 21 unless resized. `null` where it is not
   * known: for a row past the sheet's last, one a queued change inserts, whose height Google gives
   * it, and, where every cell of the range is one a queued change inserts and the connected
   * account may only read the spreadsheet, for every row, since the rows beside them cannot be
   * read for their sizes.
   */
  rowHeights: (number | null)[];
  /**
   * The width of each column of the range, in pixels: 100 unless resized. `null` where it is not
   * known: for a column past the sheet's last, one a queued change inserts, and, as for
   * `rowHeights`, every column of a range of inserted cells read with an account that may only
   * read the spreadsheet.
   */
  columnWidths: (number | null)[];
  /**
   * A1 names (no sheet, such as `B3`) of cells in this range whose formatting is not known until
   * queued changes apply: cells of rows or columns a queued change inserts, and cells a queued
   * merge covers, which take its top-left cell's. They read `null`.
   */
  pendingCells?: string[];
  /**
   * The first queued change that no longer applies. It and the changes queued after it are not
   * shown.
   */
  queuedChangeConflict?: string;
};

/**
 * Read-only access to one Google spreadsheet. With changes queued, reads show them as entered (see
 * `pendingCells`).
 *
 * A `<user-focus>` on this spreadsheet says which worksheet the user was viewing: its `anchor` is
 * the worksheet's `id`, then `!` and the cell or range they had picked, such as `B7` or `B7:D9`.
 * A range names its worksheet by title, and a queued change can rename one: take the title from
 * `getSpreadsheet()`, of the worksheet with that `id`, never from the `label`, which gives the
 * title as last saved. Its body is what those cells hold, a range's as lines of tab-separated
 * cells, or the text they had selected. Cells given with no body are empty, or were not all on
 * the user's screen: read them. Cells are told as picked only for as long as the worksheet's size
 * and its queued changes read as they did when the user picked them.
 * A body that starts with the line `(shown with changes not yet approved)` holds values that
 * changes still awaiting approval enter, which the spreadsheet does not hold yet, and a cell such
 * a change clears is empty in it.
 */
export interface GoogleSpreadsheetReadSession {
  /** Return spreadsheet metadata and its worksheet list. */
  getSpreadsheet(): Promise<SpreadsheetInfo>;

  /**
   * Read a bounded A1 range, such as `'Sales 2026'!A1:F200`.
   * Whole-row, whole-column, named, and unbounded ranges are not accepted. The read throws if the
   * response exceeds 5 MiB; request a smaller range when cells contain large values.
   */
  readRange(
    range: string,
    options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange>;

  /**
   * Read several bounded A1 ranges in one request. At most 20 ranges and 50,000 total cells may
   * be requested at once. The combined response must not exceed 5 MiB.
   */
  readRanges(
    ranges: string[],
    options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange[]>;

  /**
   * Read the formatting of a bounded A1 range, such as `'Sales 2026'!A1:F20`, accepted as
   * `readRange` accepts one, with the merged cells it overlaps and the size of its rows and
   * columns. At most 10,000 cells may be requested, and the response must not exceed 5 MiB.
   */
  readFormats(range: string): Promise<SpreadsheetFormats>;
}
