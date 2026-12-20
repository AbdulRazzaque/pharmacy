import XLSXStyle from 'xlsx-js-style';
import { saveAs } from '../../utils/fileDownload';
import moment from 'moment';

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const DISPOSABLE_TYPES = new Set([
  'disposable', 'b bag', 'catgut', 'surgical suture', 'surgical', 'suture',
  'tube', 'microscope', 'printer', 'machine', 'non strile', 'trimmer',
  'cup', 'cover', 'reader', 'kit', 'abdurtype'
]);

const isDisposableRow = (row) => {
  if (row?.valuation?.category) return row.valuation.category === 'DISPOSABLE';
  if (row?.category) return row.category === 'DISPOSABLE';
  const t = (row?.type || '').trim().toLowerCase();
  if (DISPOSABLE_TYPES.has(t)) return true;
  if (!t) {
    return /syringe|needle|cannula|glove|bandage|cotton|catheter|microchip|blade|gauze|mask|iv set|gel tube|edta tube/i.test(row?.productName || '');
  }
  return false;
};

const colLetter = (c) => XLSXStyle.utils.encode_col(c);

const toExcelDateSerial = (year, monthIdx) => {
  const utc = Date.UTC(year, monthIdx, 1);
  const epoch = Date.UTC(1899, 11, 30);
  return Math.round((utc - epoch) / 86400000);
};

const formatItemLabel = (row) => {
  const parts = [];
  const pushPart = (val) => {
    const str = String(val || '').trim();
    if (!str) return;
    const joined = parts.join(' ').toLowerCase();
    if (!joined.includes(str.toLowerCase())) {
      parts.push(str);
    }
  };
  pushPart(row.productName);
  pushPart(row.companyName);
  pushPart(row.type);
  pushPart(row.unit);
  return parts.join(' ') || row.productName || 'N/A';
};

// Base styles matching Inventory Valuation.xlsx Sheet1
const FONT_BASE = { name: 'Aptos Narrow', sz: 11, color: { rgb: '000000' } };
const FONT_BOLD = { name: 'Aptos Narrow', sz: 11, bold: true, color: { rgb: '000000' } };
const FONT_GROUP_BLUE = { name: 'Aptos Narrow', sz: 11, bold: true, color: { rgb: '1E3A8A' } };

const THIN = { style: 'thin', color: { rgb: '000000' } };
const MED = { style: 'medium', color: { rgb: '000000' } };
const BLUE_MED = { style: 'medium', color: { rgb: '2563EB' } };

const borderAllThin = { top: THIN, bottom: THIN, left: THIN, right: THIN };
const makeBorder = (top = THIN, bottom = THIN, left = THIN, right = THIN) => ({
  ...(top ? { top } : {}),
  ...(bottom ? { bottom } : {}),
  ...(left ? { left } : {}),
  ...(right ? { right } : {}),
});

const fillRgb = (rgb) => ({ patternType: 'solid', fgColor: { rgb } });

const HDR_GRAY = fillRgb('F2F2F2');
const HDR_MONTH_EVEN = fillRgb('CAEEFB'); // Jan, Mar, May, Jul, Sep, Nov
const HDR_MONTH_ODD = fillRgb('FBE3D6');  // Feb, Apr, Jun, Aug, Oct, Dec
const HDR_IN = fillRgb('C2F1C8');         // Mint Green
const HDR_OUT = fillRgb('F2CFEE');        // Soft Lavender/Pink
const HDR_UNIT = fillRgb('DCEAF7');       // Pale Blue
const HDR_TOTAL = fillRgb('FBE3D6');      // Soft Peach
const GROUP_BLUE_FILL = fillRgb('DBEAFE');       // Multi-price group row highlight (Tailwind blue-100)
const GROUP_BLUE_ACTIVE_FILL = fillRgb('BFDBFE'); // Multi-price group active month cells (Tailwind blue-200)

const FMT_CURRENCY = '_-* #,##0.00_-;\\-* #,##0.00_-;_-* "-"??_-;_-@_-';
const FMT_QTY = '#,##0';

const buildFallbackValuation = (row, fallbackYear) => {
  const months = Array.from({ length: 12 }, () => ({
    inQty: 0,
    inValue: 0,
    inUnitPrice: 0,
    outQty: 0,
    _priceMap: new Map(),
  }));
  (row.history || []).forEach((h) => {
    const dt = h.date ? new Date(h.date) : null;
    if (!dt || Number.isNaN(dt.getTime()) || dt.getUTCFullYear() !== fallbackYear) return;
    const m = dt.getUTCMonth();
    const q = Number(h.quantity || 0);
    const pPrice = Number(h.purchasingPrice || 0);
    const v = Number(h.totalValue ?? (q * pPrice));
    months[m].inQty += q;
    months[m].inValue += v;
    if (q > 0) {
      const pk = Number(pPrice.toFixed(4));
      if (!months[m]._priceMap.has(pk)) {
        months[m]._priceMap.set(pk, { unitPrice: pPrice, qty: 0, value: 0 });
      }
      const pb = months[m]._priceMap.get(pk);
      pb.qty += q;
      pb.value += v;
    }
  });
  let sumInQ = 0;
  let sumInV = 0;
  const cleanMonths = months.map((m) => {
    const inUnitPrice = m.inQty > 0 ? m.inValue / m.inQty : 0;
    sumInQ += m.inQty;
    sumInV += m.inValue;
    return {
      inQty: m.inQty,
      inValue: m.inValue,
      inUnitPrice,
      outQty: m.outQty,
      priceBreakdown: Array.from(m._priceMap.values()),
    };
  });
  const avg = sumInQ > 0 ? sumInV / sumInQ : Number(row.exactAveragePrice ?? row.averagePurchasePrice ?? 0);
  return {
    reportYear: fallbackYear,
    openingQty: 0,
    openingUnitPrice: 0,
    months: cleanMonths,
    calculatedClosingQty: sumInQ,
    weightedAveragePrice: avg,
    physicalClosingQty: sumInQ,
    physicalUnitPrice: avg,
    fallbackUnitPrice: avg,
  };
};

// Normalize each month's price breakdown cleanly (preserve distinct prices only)
const getDistinctMonthEntries = (mData) => {
  if (Array.isArray(mData?.priceBreakdown) && mData.priceBreakdown.length > 0) {
    return mData.priceBreakdown.filter((p) => Number(p.qty || 0) > 0);
  }
  const q = Number(mData?.inQty || 0);
  const u = Number(mData?.inUnitPrice || 0);
  const v = Number(mData?.inValue ?? (q * u));
  return q > 0 ? [{ qty: q, unitPrice: u, value: v }] : [];
};

export const exportInventoryValuationExcel = (list = []) => {
  if (!Array.isArray(list) || list.length === 0) {
    return false;
  }

  // Detect active reportYear
  let reportYear = new Date().getUTCFullYear();
  for (const r of list) {
    if (r?.valuation?.reportYear) {
      reportYear = r.valuation.reportYear;
      break;
    }
  }
  const fyLabel = `FY${reportYear}`;
  const yrShort = String(reportYear).slice(-2);

  const drugs = [];
  const disposables = [];
  list.forEach((row) => {
    if (isDisposableRow(row)) disposables.push(row);
    else drugs.push(row);
  });

  const sections = [];
  if (drugs.length > 0) sections.push({ title: 'DRUGS', rows: drugs });
  if (disposables.length > 0) sections.push({ title: 'DISPOSABLE ', rows: disposables });
  if (sections.length === 0) sections.push({ title: 'DRUGS', rows: list });

  const ws = {};
  const merges = [];
  const rowHeights = [];

  const setCell = (r, c, cellObj) => {
    const addr = XLSXStyle.utils.encode_cell({ r, c });
    ws[addr] = cellObj;
  };

  // Paint styled rectangular range (so merged cells keep full borders and fills)
  const paintRange = (r1, c1, r2, c2, styleFn) => {
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        const addr = XLSXStyle.utils.encode_cell({ r, c });
        const existing = ws[addr] || { v: '', t: 's' };
        existing.s = styleFn(r, c, existing.s);
        ws[addr] = existing;
      }
    }
  };

  let curRow = 0; // 0-indexed row cursor

  const writeSectionHeader = (sectionTitle) => {
    const h0 = curRow;
    const h1 = curRow + 1;
    const h2 = curRow + 2;
    const h3 = curRow + 3;

    rowHeights[h0] = { hpt: 16 };
    rowHeights[h1] = { hpt: 16.5 };
    rowHeights[h2] = { hpt: 16 };
    rowHeights[h3] = { hpt: 16 };

    // A(h0):A(h3) - Category title
    setCell(h0, 0, { v: sectionTitle, t: 's' });
    merges.push({ s: { r: h0, c: 0 }, e: { r: h3, c: 0 } });
    paintRange(h0, 0, h3, 0, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: borderAllThin,
    }));

    // B(h0):D(h1) - OPENING STOCKS
    setCell(h0, 1, { v: 'OPENING STOCKS', t: 's' });
    merges.push({ s: { r: h0, c: 1 }, e: { r: h1, c: 3 } });
    paintRange(h0, 1, h1, 3, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: borderAllThin,
    }));

    // Opening subheaders B/C/D merged h2:h3
    ['Qty', 'Unit', 'Total'].forEach((lbl, idx) => {
      const col = 1 + idx;
      setCell(h2, col, { v: lbl, t: 's' });
      merges.push({ s: { r: h2, c: col }, e: { r: h3, c: col } });
      paintRange(h2, col, h3, col, () => ({
        font: FONT_BOLD,
        fill: HDR_GRAY,
        alignment: { horizontal: 'center', vertical: 'center' },
        border: borderAllThin,
      }));
    });

    // E(h0):AZ(h0) - QTY MOVEMENTS
    setCell(h0, 4, { v: 'QTY MOVEMENTS', t: 's' });
    merges.push({ s: { r: h0, c: 4 }, e: { r: h0, c: 51 } });
    paintRange(h0, 4, h0, 51, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: borderAllThin,
    }));

    // 12 Months (E..AZ)
    for (let m = 0; m < 12; m++) {
      const c = 4 + m * 4;
      const monthFill = m % 2 === 0 ? HDR_MONTH_EVEN : HDR_MONTH_ODD;

      setCell(h1, c, { v: toExcelDateSerial(reportYear, m), t: 'n', z: 'mmm-yy' });
      merges.push({ s: { r: h1, c }, e: { r: h1, c: c + 3 } });
      paintRange(h1, c, h1, c + 3, (r, col) => ({
        font: FONT_BOLD,
        fill: monthFill,
        numFmt: 'mmm-yy',
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder(THIN, THIN, col === c ? MED : THIN, col === c + 3 ? MED : THIN),
      }));

      setCell(h2, c, { v: 'IN', t: 's' });
      merges.push({ s: { r: h2, c }, e: { r: h2, c: c + 2 } });
      paintRange(h2, c, h2, c + 2, (r, col) => ({
        font: FONT_BOLD,
        fill: HDR_IN,
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder(MED, THIN, col === c ? MED : THIN, THIN),
      }));

      setCell(h2, c + 3, { v: 'OUT', t: 's' });
      merges.push({ s: { r: h2, c: c + 3 }, e: { r: h3, c: c + 3 } });
      paintRange(h2, c + 3, h3, c + 3, () => ({
        font: FONT_BOLD,
        fill: HDR_OUT,
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder(MED, THIN, THIN, MED),
      }));

      setCell(h3, c, {
        v: 'Qty',
        t: 's',
        s: { font: FONT_BOLD, fill: HDR_GRAY, alignment: { horizontal: 'center', vertical: 'center' }, border: makeBorder(THIN, THIN, MED, THIN) },
      });
      setCell(h3, c + 1, {
        v: 'Unit',
        t: 's',
        s: { font: FONT_BOLD, fill: HDR_UNIT, alignment: { horizontal: 'center', vertical: 'center' }, border: borderAllThin },
      });
      setCell(h3, c + 2, {
        v: 'Total ',
        t: 's',
        s: { font: FONT_BOLD, fill: HDR_TOTAL, alignment: { horizontal: 'center', vertical: 'center' }, border: borderAllThin },
      });
    }

    // BA(h0):BC(h2) - FY{year}
    setCell(h0, 52, { v: fyLabel, t: 's' });
    merges.push({ s: { r: h0, c: 52 }, e: { r: h2, c: 54 } });
    paintRange(h0, 52, h2, 54, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: borderAllThin,
    }));

    setCell(h3, 52, { v: 'Qty', t: 's', s: { font: FONT_BOLD, fill: HDR_GRAY, alignment: { horizontal: 'center', vertical: 'center' }, border: borderAllThin } });
    setCell(h3, 53, { v: 'Unit', t: 's', s: { font: FONT_BOLD, fill: HDR_UNIT, alignment: { horizontal: 'center', vertical: 'center' }, border: borderAllThin } });
    setCell(h3, 54, { v: 'Total ', t: 's', s: { font: FONT_BOLD, fill: HDR_TOTAL, alignment: { horizontal: 'center', vertical: 'center' }, border: borderAllThin } });

    // BD(h0):BF(h1) - CLOSING STOCK
    setCell(h0, 55, { v: 'CLOSING STOCK', t: 's' });
    merges.push({ s: { r: h0, c: 55 }, e: { r: h1, c: 57 } });
    paintRange(h0, 55, h1, 57, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: borderAllThin,
    }));

    ['Qty', 'Unit', 'Total'].forEach((lbl, idx) => {
      const col = 55 + idx;
      setCell(h2, col, { v: lbl, t: 's' });
      merges.push({ s: { r: h2, c: col }, e: { r: h3, c: col } });
      paintRange(h2, col, h3, col, () => ({
        font: FONT_BOLD,
        fill: HDR_GRAY,
        alignment: { horizontal: 'center', vertical: 'center' },
        border: borderAllThin,
      }));
    });

    // BG(h0):BG(h3) - VARIANCE
    setCell(h0, 58, { v: 'VARIANCE', t: 's' });
    merges.push({ s: { r: h0, c: 58 }, e: { r: h3, c: 58 } });
    paintRange(h0, 58, h3, 58, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: borderAllThin,
    }));

    // BH(h0):BH(h3) - GROUP (Multi-Price Month)
    setCell(h0, 59, { v: 'GROUP', t: 's' });
    merges.push({ s: { r: h0, c: 59 }, e: { r: h3, c: 59 } });
    paintRange(h0, 59, h3, 59, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: borderAllThin,
    }));

    // BI(h0):BI(h3) - GROUP AVG
    setCell(h0, 60, { v: 'GROUP AVG', t: 's' });
    merges.push({ s: { r: h0, c: 60 }, e: { r: h3, c: 60 } });
    paintRange(h0, 60, h3, 60, () => ({
      font: FONT_BOLD,
      fill: HDR_GRAY,
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: borderAllThin,
    }));

    curRow += 4;
  };

  sections.forEach((sec, secIdx) => {
    if (secIdx > 0) {
      rowHeights[curRow] = { hpt: 15 };
      rowHeights[curRow + 1] = { hpt: 15 };
      curRow += 2;
    }

    writeSectionHeader(sec.title);
    const dataStartExcelRow = curRow + 1;

    sec.rows.forEach((item) => {
      const val = item.valuation || buildFallbackValuation(item, reportYear);
      const itemLabel = formatItemLabel(item);
      const monthsArr = val.months || [];

      // Partition months into single-price (or empty) vs multi-price groups (groupCount > 1)
      const singleMonthEntry = Array(12).fill(null);
      const multiPriceGroups = []; // [{ monthIdx, entries: [{qty, unitPrice, value}], outQty }]
      for (let m = 0; m < 12; m++) {
        const mData = monthsArr[m] || { inQty: 0, inUnitPrice: 0, inValue: 0, outQty: 0 };
        const entries = getDistinctMonthEntries(mData);
        if (entries.length > 1) {
          multiPriceGroups.push({ monthIdx: m, entries });
        } else if (entries.length === 1) {
          singleMonthEntry[m] = entries[0];
        }
      }

      // Build the exact physical spreadsheet row descriptors for this product:
      // Row 0 (primary) carries Opening + single-price months + ALL monthly OUTs + Closing/Physical/Variance.
      // Multi-price group 0 starts on Row 0 (entry 0) and continues on Row 1..k-1.
      // Any additional multi-price groups (e.g. Oct after Sep) get their own dedicated group rows after that.
      const productRowSpecs = [];
      if (multiPriceGroups.length === 0) {
        productRowSpecs.push({
          isPrimary: true,
          isGroupHighlighted: false,
          activeGroupMonthIdx: null,
          groupKey: null,
          groupLabel: '',
          groupEntry: null,
          groupTotalQty: 0,
          groupTotalVal: 0,
        });
      } else {
        multiPriceGroups.forEach((grp, gIdx) => {
          const groupTotalQty = grp.entries.reduce((s, e) => s + Number(e.qty || 0), 0);
          const groupTotalVal = grp.entries.reduce((s, e) => s + Number(e.value ?? (Number(e.qty || 0) * Number(e.unitPrice || 0))), 0);
          const groupLabel = `${MONTH_ABBR[grp.monthIdx]}-${yrShort} (${grp.entries.length})`;

          grp.entries.forEach((entry, eIdx) => {
            const isPrimary = (gIdx === 0 && eIdx === 0);
            productRowSpecs.push({
              isPrimary,
              isGroupHighlighted: true,
              isGroupFirstRow: eIdx === 0,
              isGroupLastRow: eIdx === grp.entries.length - 1,
              activeGroupMonthIdx: grp.monthIdx,
              groupId: `${gIdx}`,
              groupLabel,
              groupEntry: entry,
              groupTotalQty,
              groupTotalVal,
              groupAvgVal: groupTotalQty > 0 ? (groupTotalVal / groupTotalQty) : 0,
            });
          });
        });
      }

      const rStart = curRow;
      const erStart = rStart + 1;
      const erEnd = rStart + productRowSpecs.length;

      // Track each group's 1-indexed Excel start/end rows so GROUP AVG uses live SUM formulas
      const groupBounds = new Map();
      productRowSpecs.forEach((spec, idx) => {
        if (!spec.isGroupHighlighted) return;
        const er = rStart + idx + 1;
        if (!groupBounds.has(spec.groupId)) {
          groupBounds.set(spec.groupId, { start: er, end: er, monthIdx: spec.activeGroupMonthIdx });
        } else {
          groupBounds.get(spec.groupId).end = er;
        }
      });

      const openingQty = Number(val.openingQty || 0);
      const openingUnit = Number(val.openingUnitPrice || 0);
      const openingTotal = openingQty * openingUnit;

      // Compute product-wide IN & OUT totals across all months for primary row's cached formula values
      let prodTotalInQty = 0;
      let prodTotalInVal = 0;
      let prodTotalOutQty = 0;
      for (let m = 0; m < 12; m++) {
        const mData = monthsArr[m] || { inQty: 0, inValue: 0, outQty: 0 };
        prodTotalInQty += Number(mData.inQty || 0);
        prodTotalInVal += Number(mData.inValue ?? (Number(mData.inQty || 0) * Number(mData.inUnitPrice || 0)));
        prodTotalOutQty += Number(mData.outQty || 0);
      }

      productRowSpecs.forEach((spec, idx) => {
        const r = rStart + idx;
        const er = r + 1;
        rowHeights[r] = { hpt: 15.5 };

        const isBlue = spec.isGroupHighlighted;
        const rowFill = isBlue ? GROUP_BLUE_FILL : undefined;
        const rowFont = FONT_BASE;
        const rowBoldFont = FONT_BOLD;
        const topBdr = isBlue && spec.isGroupFirstRow ? BLUE_MED : THIN;
        const botBdr = isBlue && spec.isGroupLastRow ? BLUE_MED : THIN;

        // Col A: Item Name
        setCell(r, 0, {
          v: itemLabel,
          t: 's',
          s: {
            font: isBlue ? FONT_BOLD : rowFont,
            ...(rowFill ? { fill: rowFill } : {}),
            alignment: { horizontal: 'left', vertical: 'center' },
            border: makeBorder(topBdr, botBdr, THIN, THIN),
          },
        });

        // Col B, C, D: Opening Stock (Primary row only; blank on continuation rows to prevent double-counting)
        if (spec.isPrimary) {
          setCell(r, 1, {
            v: openingQty, t: 'n', z: FMT_QTY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });
          setCell(r, 2, {
            v: openingUnit, t: 'n', z: FMT_CURRENCY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });
          setCell(r, 3, {
            v: openingTotal, t: 'n', f: `B${er}*C${er}`, z: FMT_CURRENCY,
            s: { font: rowBoldFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });
        } else {
          for (let c = 1; c <= 3; c++) {
            setCell(r, c, {
              v: '', t: 's',
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), border: makeBorder(topBdr, botBdr, THIN, THIN) },
            });
          }
        }

        // Cols E..AZ: 12 Months
        const fyQtySumRanges = [];
        const fyValSumRanges = [];
        const fyCalcTerms = [`B${erStart}`];

        for (let m = 0; m < 12; m++) {
          const c = 4 + m * 4;
          const mData = monthsArr[m] || { inQty: 0, inUnitPrice: 0, inValue: 0, outQty: 0 };
          const qtyCol = colLetter(c);
          const unitCol = colLetter(c + 1);
          const valCol = colLetter(c + 2);
          const outCol = colLetter(c + 3);

          fyQtySumRanges.push(`SUM(${qtyCol}${erStart}:${qtyCol}${erEnd})`);
          fyValSumRanges.push(`SUM(${valCol}${erStart}:${valCol}${erEnd})`);
          fyCalcTerms.push(`+SUM(${qtyCol}${erStart}:${qtyCol}${erEnd})-${outCol}${erStart}`);

          const isActiveGroupMonth = spec.activeGroupMonthIdx === m && spec.groupEntry;
          const activeInFill = isActiveGroupMonth ? GROUP_BLUE_ACTIVE_FILL : rowFill;

          if (isActiveGroupMonth) {
            const inQ = Number(spec.groupEntry.qty || 0);
            const inU = Number(spec.groupEntry.unitPrice || 0);
            const inV = Number(spec.groupEntry.value ?? (inQ * inU));
            setCell(r, c, {
              v: inQ, t: 'n', z: FMT_QTY,
              s: { font: FONT_BOLD, ...(activeInFill ? { fill: activeInFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, MED, THIN) },
            });
            setCell(r, c + 1, {
              v: inU, t: 'n', z: FMT_CURRENCY,
              s: { font: FONT_BOLD, ...(activeInFill ? { fill: activeInFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
            });
            setCell(r, c + 2, {
              v: inV, t: 'n', f: `${qtyCol}${er}*${unitCol}${er}`, z: FMT_CURRENCY,
              s: { font: FONT_BOLD, ...(activeInFill ? { fill: activeInFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
            });
          } else if (spec.isPrimary) {
            const sEntry = singleMonthEntry[m];
            const inQ = sEntry ? Number(sEntry.qty || 0) : 0;
            const inU = sEntry ? Number(sEntry.unitPrice || 0) : 0;
            const inV = sEntry ? Number(sEntry.value ?? (inQ * inU)) : 0;
            setCell(r, c, {
              v: inQ, t: 'n', z: FMT_QTY,
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, MED, THIN) },
            });
            setCell(r, c + 1, {
              v: inU, t: 'n', z: FMT_CURRENCY,
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
            });
            setCell(r, c + 2, {
              v: inV, t: 'n', f: `${qtyCol}${er}*${unitCol}${er}`, z: FMT_CURRENCY,
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
            });
          } else {
            // Non-active month on continuation row -> leave blank cleanly
            setCell(r, c, { v: '', t: 's', s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), border: makeBorder(topBdr, botBdr, MED, THIN) } });
            setCell(r, c + 1, { v: '', t: 's', s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), border: makeBorder(topBdr, botBdr, THIN, THIN) } });
            setCell(r, c + 2, { v: '', t: 's', s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), border: makeBorder(topBdr, botBdr, THIN, THIN) } });
          }

          // OUT Qty on primary row only; blank on continuation rows
          if (spec.isPrimary) {
            const outQ = Number(mData.outQty || 0);
            setCell(r, c + 3, {
              v: outQ, t: 'n', z: FMT_QTY,
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, MED) },
            });
          } else {
            setCell(r, c + 3, {
              v: '', t: 's',
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), border: makeBorder(topBdr, botBdr, THIN, MED) },
            });
          }
        }

        // Cols BA..BG (Closing, Weighted Avg, Closing Total, Physical, Actual Unit, Actual Total, Variance) on primary row only
        if (spec.isPrimary) {
          const calcClosingQty = openingQty + prodTotalInQty - prodTotalOutQty;
          setCell(r, 52, {
            v: calcClosingQty, t: 'n', f: fyCalcTerms.join(''), z: FMT_QTY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });

          const weightedAvgPrice = prodTotalInQty > 0 ? (prodTotalInVal / prodTotalInQty) : 0;
          const allQtyExpr = fyQtySumRanges.join('+');
          const allValExpr = fyValSumRanges.join('+');
          setCell(r, 53, {
            v: weightedAvgPrice, t: 'n', f: `IF((${allQtyExpr})>0,(${allValExpr})/(${allQtyExpr}),0)`, z: FMT_CURRENCY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });

          const calcClosingVal = calcClosingQty * weightedAvgPrice;
          setCell(r, 54, {
            v: calcClosingVal, t: 'n', f: `BA${er}*BB${er}`, z: FMT_CURRENCY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });

          const physQty = Number(val.physicalClosingQty ?? 0);
          setCell(r, 55, {
            v: physQty, t: 'n', z: FMT_QTY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'center', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });

          const fallbackUnit = Number(val.fallbackUnitPrice || 0);
          const physUnit = weightedAvgPrice > 0 ? weightedAvgPrice : fallbackUnit;
          const physUnitFormula = fallbackUnit > 0
            ? `IF(BB${er}>0,BB${er},${Number(fallbackUnit.toFixed(6))})`
            : `BB${er}`;
          setCell(r, 56, {
            v: physUnit, t: 'n', f: physUnitFormula, z: FMT_CURRENCY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });

          const physTotal = physQty * physUnit;
          setCell(r, 57, {
            v: physTotal, t: 'n', f: `BE${er}*BD${er}`, z: FMT_CURRENCY,
            s: { font: rowBoldFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });

          const variance = physQty - calcClosingQty;
          setCell(r, 58, {
            v: variance, t: 'n', f: `BD${er}-BA${er}`, z: FMT_QTY,
            s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(topBdr, botBdr, THIN, THIN) },
          });
        } else {
          for (let c = 52; c <= 58; c++) {
            setCell(r, c, {
              v: '', t: 's',
              s: { font: rowFont, ...(rowFill ? { fill: rowFill } : {}), border: makeBorder(topBdr, botBdr, THIN, THIN) },
            });
          }
        }

        // Col BH (59): GROUP label, Col BI (60): GROUP AVG (shown on EVERY row of the group!)
        if (isBlue) {
          const bnd = groupBounds.get(spec.groupId);
          const gQtyCol = colLetter(4 + bnd.monthIdx * 4);
          const gValCol = colLetter(4 + bnd.monthIdx * 4 + 2);
          const groupAvgFormula = `IF(SUM(${gQtyCol}${bnd.start}:${gQtyCol}${bnd.end})>0,SUM(${gValCol}${bnd.start}:${gValCol}${bnd.end})/SUM(${gQtyCol}${bnd.start}:${gQtyCol}${bnd.end}),0)`;

          setCell(r, 59, {
            v: spec.groupLabel,
            t: 's',
            s: {
              font: FONT_GROUP_BLUE,
              fill: GROUP_BLUE_ACTIVE_FILL,
              alignment: { horizontal: 'center', vertical: 'center' },
              border: makeBorder(topBdr, botBdr, THIN, THIN),
            },
          });
          setCell(r, 60, {
            v: spec.groupAvgVal,
            t: 'n',
            f: groupAvgFormula,
            z: FMT_CURRENCY,
            s: {
              font: FONT_GROUP_BLUE,
              fill: GROUP_BLUE_ACTIVE_FILL,
              numFmt: FMT_CURRENCY,
              alignment: { horizontal: 'right', vertical: 'center' },
              border: makeBorder(topBdr, botBdr, THIN, THIN),
            },
          });
        } else {
          setCell(r, 59, { v: '', t: 's', s: { font: rowFont, border: borderAllThin } });
          setCell(r, 60, { v: '', t: 's', s: { font: rowFont, border: borderAllThin } });
        }
      });

      curRow += productRowSpecs.length;
    });

    // Category Total Row
    const dataEndExcelRow = curRow;
    const totRow = curRow;
    const tr = totRow + 1;
    rowHeights[totRow] = { hpt: 18 };

    const totStyleBase = { font: FONT_BOLD, fill: HDR_GRAY, border: borderAllThin };
    setCell(totRow, 0, {
      v: `TOTAL ${sec.title.trim()}`,
      t: 's',
      s: { ...totStyleBase, alignment: { horizontal: 'left', vertical: 'center' } },
    });

    const sumColFormula = (col) => `SUM(${col}${dataStartExcelRow}:${col}${dataEndExcelRow})`;
    setCell(totRow, 1, { v: 0, t: 'n', f: sumColFormula('B'), z: FMT_QTY, s: { ...totStyleBase, numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 2, { v: '', t: 's', s: { ...totStyleBase, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 3, { v: 0, t: 'n', f: sumColFormula('D'), z: FMT_CURRENCY, s: { ...totStyleBase, numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' } } });

    const totInQtyRefs = [];
    const totInValRefs = [];
    for (let m = 0; m < 12; m++) {
      const c = 4 + m * 4;
      const qC = colLetter(c);
      const vC = colLetter(c + 2);
      const oC = colLetter(c + 3);
      totInQtyRefs.push(`${qC}${tr}`);
      totInValRefs.push(`${vC}${tr}`);

      setCell(totRow, c, { v: 0, t: 'n', f: sumColFormula(qC), z: FMT_QTY, s: { ...totStyleBase, numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(THIN, THIN, MED, THIN) } });
      setCell(totRow, c + 1, { v: '', t: 's', s: { ...totStyleBase, alignment: { horizontal: 'right', vertical: 'center' } } });
      setCell(totRow, c + 2, { v: 0, t: 'n', f: sumColFormula(vC), z: FMT_CURRENCY, s: { ...totStyleBase, numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' } } });
      setCell(totRow, c + 3, { v: 0, t: 'n', f: sumColFormula(oC), z: FMT_QTY, s: { ...totStyleBase, numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' }, border: makeBorder(THIN, THIN, THIN, MED) } });
    }

    setCell(totRow, 52, { v: 0, t: 'n', f: sumColFormula('BA'), z: FMT_QTY, s: { ...totStyleBase, numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 53, {
      v: 0, t: 'n',
      f: `IF((${totInQtyRefs.join('+')})>0,(${totInValRefs.join('+')})/(${totInQtyRefs.join('+')}),0)`,
      z: FMT_CURRENCY,
      s: { ...totStyleBase, numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' } },
    });
    setCell(totRow, 54, { v: 0, t: 'n', f: sumColFormula('BC'), z: FMT_CURRENCY, s: { ...totStyleBase, numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 55, { v: 0, t: 'n', f: sumColFormula('BD'), z: FMT_QTY, s: { ...totStyleBase, numFmt: FMT_QTY, alignment: { horizontal: 'center', vertical: 'center' } } });
    setCell(totRow, 56, { v: '', t: 's', s: { ...totStyleBase, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 57, { v: 0, t: 'n', f: sumColFormula('BF'), z: FMT_CURRENCY, s: { ...totStyleBase, numFmt: FMT_CURRENCY, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 58, { v: 0, t: 'n', f: sumColFormula('BG'), z: FMT_QTY, s: { ...totStyleBase, numFmt: FMT_QTY, alignment: { horizontal: 'right', vertical: 'center' } } });
    setCell(totRow, 59, { v: '', t: 's', s: { ...totStyleBase, alignment: { horizontal: 'center', vertical: 'center' } } });
    setCell(totRow, 60, { v: '', t: 's', s: { ...totStyleBase, alignment: { horizontal: 'right', vertical: 'center' } } });

    const numVal = (cell) => (cell && typeof cell.v === 'number' && Number.isFinite(cell.v) ? cell.v : 0);
    let sumOpenQ = 0, sumOpenV = 0, sumCalcQ = 0, sumCalcV = 0, sumPhysQ = 0, sumPhysV = 0, sumVar = 0;
    const sumM = Array.from({ length: 12 }, () => ({ q: 0, v: 0, o: 0 }));
    for (let rIdx = dataStartExcelRow - 1; rIdx < dataEndExcelRow; rIdx++) {
      sumOpenQ += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 1 })]);
      sumOpenV += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 3 })]);
      for (let m = 0; m < 12; m++) {
        const c = 4 + m * 4;
        sumM[m].q += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c })]);
        sumM[m].v += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: c + 2 })]);
        sumM[m].o += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: c + 3 })]);
      }
      sumCalcQ += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 52 })]);
      sumCalcV += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 54 })]);
      sumPhysQ += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 55 })]);
      sumPhysV += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 57 })]);
      sumVar += numVal(ws[XLSXStyle.utils.encode_cell({ r: rIdx, c: 58 })]);
    }
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 1 })].v = sumOpenQ;
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 3 })].v = sumOpenV;
    let secPurchaseQ = 0, secPurchaseV = 0;
    for (let m = 0; m < 12; m++) {
      const c = 4 + m * 4;
      ws[XLSXStyle.utils.encode_cell({ r: totRow, c })].v = sumM[m].q;
      ws[XLSXStyle.utils.encode_cell({ r: totRow, c: c + 2 })].v = sumM[m].v;
      ws[XLSXStyle.utils.encode_cell({ r: totRow, c: c + 3 })].v = sumM[m].o;
      secPurchaseQ += sumM[m].q;
      secPurchaseV += sumM[m].v;
    }
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 52 })].v = sumCalcQ;
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 53 })].v = secPurchaseQ > 0 ? (secPurchaseV / secPurchaseQ) : 0;
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 54 })].v = sumCalcV;
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 55 })].v = sumPhysQ;
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 57 })].v = sumPhysV;
    ws[XLSXStyle.utils.encode_cell({ r: totRow, c: 58 })].v = sumVar;

    curRow++;
  });

  ws['!ref'] = XLSXStyle.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(0, curRow - 1), c: 60 } });
  ws['!merges'] = merges;
  ws['!rows'] = rowHeights;

  const cols = [{ wch: 52 }]; // A
  cols.push({ wch: 9 }, { wch: 10 }, { wch: 13 }); // B-D Opening
  for (let m = 0; m < 12; m++) {
    cols.push({ wch: 9 }, { wch: 10 }, { wch: 13 }, { wch: 9 }); // Qty, Unit, Total, OUT
  }
  cols.push({ wch: 10 }, { wch: 11 }, { wch: 14 }); // BA-BC FY Closing
  cols.push({ wch: 10 }, { wch: 11 }, { wch: 15 }); // BD-BF Physical Closing
  cols.push({ wch: 11 }); // BG Variance
  cols.push({ wch: 13 }, { wch: 13 }); // BH Group, BI Group Avg
  ws['!cols'] = cols;
  ws['!views'] = [{ state: 'frozen', xSplit: 1, ySplit: 0 }];

  const wb = XLSXStyle.utils.book_new();
  XLSXStyle.utils.book_append_sheet(wb, ws, 'Sheet1');

  const outBytes = XLSXStyle.write(wb, { bookType: 'xlsx', type: 'array' });
  saveAs(
    new Blob([outBytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    `Inventory-Valuation-Average-Price-${moment().format('YYYY-MM-DD')}.xlsx`
  );
  return true;
};

export default exportInventoryValuationExcel;
