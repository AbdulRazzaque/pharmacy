const mongoose = require('mongoose');
const InventoryTransaction = require("../models/InventoryTransactionModule");
const StockBalance = require("../models/StockBalanceModule");
const Product = require("../models/ProductModule");
const Location = require("../models/LocationModule");
const Supplier = require("../models/Supplier.Module");
const StockInHeader = require("../models/StockInHeaderModule");
const StockInItem = require("../models/StockInItemModule");
const StockOutHeader = require("../models/StockOutHeaderModule");
const StockOutItem = require("../models/StockOutItemModule");
const StockOutPdf = require("../models/StockOutPdfModule");
const StockAdjustmentHeader = require("../models/StockAdjustmentHeaderModule");
const StockAdjustmentItem = require("../models/StockAdjustmentItemModule");

const parseDateRange = (startDate, endDate, from, to) => {
    let start = null;
    let end = null;

    const sVal = startDate || from;
    const eVal = endDate || to;

    if (sVal) {
        start = new Date(sVal);
        if (!isNaN(start.getTime())) {
            start.setHours(0, 0, 0, 0);
        } else {
            start = null;
        }
    }
    if (eVal) {
        end = new Date(eVal);
        if (!isNaN(end.getTime())) {
            end.setHours(23, 59, 59, 999);
        } else {
            end = null;
        }
    }
    return { start, end };
};

const normalizeObjectIds = (val) => {
    if (!val) return null;
    if (Array.isArray(val)) {
        const valid = val.map(v => String(v)).filter(v => mongoose.Types.ObjectId.isValid(v));
        return valid.length > 0 ? valid.map(v => mongoose.Types.ObjectId(v)) : null;
    }
    const str = String(val);
    return mongoose.Types.ObjectId.isValid(str) ? [mongoose.Types.ObjectId(str)] : null;
};

const reportController = {

    async getMonthlyReport(req, res) {
        try {
            const { month, year, locationId, from, to, startDate, endDate, trainerName, trainerId, trainer, doctorName } = req.body || {};
            const filter = { transactionType: 'STOCK_OUT' };

            let start = null;
            let end = null;

            if (year && month) {
                const y = Number(year);
                const m = Number(month);
                if (!isNaN(y) && !isNaN(m)) {
                    start = new Date(y, m - 1, 1, 0, 0, 0, 0);
                    end = new Date(y, m, 0, 23, 59, 59, 999);
                }
            }

            if (!start || !end) {
                const parsed = parseDateRange(startDate, endDate, from, to);
                start = parsed.start;
                end = parsed.end;
            }

            if (start && end) {
                filter.date = { $gte: start, $lte: end };
            }

            const locIds = normalizeObjectIds(locationId);
            if (locIds) {
                filter.locationId = { $in: locIds };
            }

            const txns = await InventoryTransaction.find(filter)
                .populate("productId", "name companyName type unit")
                .populate("locationId", "name doctorName trainerName")
                .populate("createdBy", "userName role")
                .sort({ date: -1, createdAt: -1 })
                .lean();

            // Fetch all locations for fallback resolution
            const allLocations = await Location.find({}).lean();
            const locationMap = new Map();
            allLocations.forEach(loc => {
                locationMap.set(String(loc._id), loc);
            });

            // Fetch StockOutPdf records for docNo level overrides/fallbacks
            const docNos = Array.from(new Set(txns.map(t => Number(t.docNo)).filter(Boolean)));
            const pdfRecords = docNos.length > 0
                ? await StockOutPdf.find({ docNo: { $in: docNos } }).lean()
                : [];
            const pdfMap = new Map();
            pdfRecords.forEach(pdf => {
                if (pdf.docNo) {
                    pdfMap.set(Number(pdf.docNo), pdf);
                }
            });

            // Fetch authoritative StockOutItems
            const itemIds = txns.map(t => t.referenceId).filter(Boolean);
            const stockOutItems = itemIds.length > 0
                ? await StockOutItem.find({ _id: { $in: itemIds } }).lean()
                : [];
            const itemMap = new Map();
            stockOutItems.forEach(item => {
                itemMap.set(String(item._id), item);
            });

            // Fetch StockOutHeaders for document totals / trainer fallbacks
            const headers = docNos.length > 0
                ? await StockOutHeader.find({ docNo: { $in: docNos } }).lean()
                : [];
            const headerMap = new Map();
            headers.forEach(h => {
                if (h.docNo) {
                    headerMap.set(Number(h.docNo), h);
                }
            });

            let rows = txns.map(t => {
                const qty = Math.abs(t.quantityDelta || 0);
                const locObj = (t.locationId && typeof t.locationId === 'object') ? t.locationId : null;
                const locIdStr = String(locObj?._id || t.locationId || '');
                const fallbackLoc = locationMap.get(locIdStr) || null;
                const pdfObj = t.docNo ? pdfMap.get(Number(t.docNo)) : null;
                const headerObj = t.docNo ? headerMap.get(Number(t.docNo)) : null;
                const stockItem = t.referenceId ? itemMap.get(String(t.referenceId)) : null;

                const resolvedLocationName = locObj?.name || fallbackLoc?.name || pdfObj?.locationName || 'Default Location';
                const resolvedDoctorName = locObj?.doctorName || fallbackLoc?.doctorName || pdfObj?.veterinarian || '';
                const resolvedTrainerName = locObj?.trainerName || fallbackLoc?.trainerName || pdfObj?.trainerName || '';

                // Authoritative financial calculations
                const itemPrice = Number(stockItem?.sellingPrice !== undefined && stockItem?.sellingPrice !== null && !isNaN(Number(stockItem.sellingPrice)) ? stockItem.sellingPrice : (t.sellingPrice || t.unitCost || 0));
                const rate = itemPrice;
                let grossAmount = Math.round((qty * rate) * 100) / 100;

                let discountPercentage = 0;
                if (stockItem && stockItem.discountPercentage !== undefined && stockItem.discountPercentage !== null) {
                    discountPercentage = Number(stockItem.discountPercentage);
                } else if (pdfObj && Array.isArray(pdfObj.items)) {
                    const pdfItem = pdfObj.items.find(pi => String(pi.productId) === String(t.productId?._id || t.productId));
                    if (pdfItem && pdfItem.discountPercentage !== undefined && pdfItem.discountPercentage !== null) {
                        discountPercentage = Number(pdfItem.discountPercentage);
                    }
                }
                if (isNaN(discountPercentage) || discountPercentage < 0) discountPercentage = 0;

                let discountAmount = 0;
                if (discountPercentage > 0) {
                    discountAmount = Math.round((grossAmount * discountPercentage / 100) * 100) / 100;
                } else if (stockItem?.discountAmount !== undefined && stockItem?.discountAmount !== null && Number(stockItem.discountAmount) > 0) {
                    discountAmount = Math.min(grossAmount, Math.round(Number(stockItem.discountAmount) * 100) / 100);
                }

                let netTotal = Math.round((grossAmount - discountAmount) * 100) / 100;

                return {
                    _id: t._id,
                    docNo: t.docNo,
                    date: t.date || t.createdAt,
                    createdAt: t.createdAt,
                    productId: t.productId,
                    productName: t.productId?.name || '',
                    companyName: t.productId?.companyName || '',
                    unit: t.unit || t.productId?.unit || '',
                    size: t.unit || t.productId?.unit || '',
                    quantity: qty,
                    rate: rate,
                    purchasingPrice: t.unitCost || 0,
                    sellingPrice: rate,
                    grossAmount: grossAmount,
                    grossTotal: grossAmount,
                    itemTotal: grossAmount,
                    discountPercentage: discountPercentage,
                    discountPercent: discountPercentage,
                    discountAmount: discountAmount,
                    netAmount: netTotal,
                    netTotal: netTotal,
                    totalAmount: netTotal, // MUST use Net Total after discount
                    total: netTotal,       // MUST use Net Total after discount
                    location: locObj || fallbackLoc || { _id: locIdStr, name: resolvedLocationName, doctorName: resolvedDoctorName, trainerName: resolvedTrainerName },
                    locationId: locIdStr || 'default',
                    locationName: resolvedLocationName,
                    doctorName: resolvedDoctorName,
                    trainerName: resolvedTrainerName,
                    remarks: t.remarks || pdfObj?.comments || ''
                };
            });

            // Filter by Trainer if provided (and not 'all')
            const rawTargetTrainer = (trainerName || trainer || trainerId || '').trim();
            const normTargetTrainer = rawTargetTrainer.toLowerCase().replace(/[.\-_,]/g, ' ').replace(/\s+/g, ' ').trim();
            if (normTargetTrainer && normTargetTrainer !== 'all' && normTargetTrainer !== 'all trainers') {
                rows = rows.filter(r => {
                    const normTName = (r.trainerName || '').toLowerCase().replace(/[.\-_,]/g, ' ').replace(/\s+/g, ' ').trim();
                    if (!normTName) return false;
                    return normTName === normTargetTrainer ||
                        (normTargetTrainer.length >= 3 && normTName.includes(normTargetTrainer)) ||
                        (normTName.length >= 3 && normTargetTrainer.includes(normTName));
                });
            }

            // Filter by Doctor if provided (and not 'all')
            const targetDoctor = (doctorName || '').trim().toLowerCase();
            if (targetDoctor && targetDoctor !== 'all' && targetDoctor !== 'all doctors') {
                rows = rows.filter(r => {
                    const dName = (r.doctorName || '').toLowerCase();
                    return dName === targetDoctor || dName.includes(targetDoctor);
                });
            }

            return res.status(200).json({ msg: "success", result: rows });
        } catch (err) {
            console.error("getMonthlyReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getMonthlyIssuedReport(req, res) {
        return reportController.getMonthlyReport(req, res);
    },

    async getStockReport(req, res) {
        try {
            const balances = await StockBalance.find({})
                .populate("productId", "name companyName type unit barcode sku")
                .populate("locationId", "name doctorName trainerName")
                .lean();

            return res.status(200).json({ msg: "success", result: balances });
        } catch (err) {
            console.error("getStockReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getStockInReport(req, res) {
        try {
            const { from, to, startDate, endDate, supplierId, productId, productIds, docNo } = req.body || {};
            const filter = { transactionType: 'STOCK_IN' };

            const { start, end } = parseDateRange(startDate, endDate, from, to);
            if (start && end) {
                filter.date = { $gte: start, $lte: end };
            } else if (start) {
                filter.date = { $gte: start };
            } else if (end) {
                filter.date = { $lte: end };
            }

            if (docNo !== undefined && docNo !== null && docNo !== '') {
                filter.docNo = Number(docNo);
            }

            const sIds = normalizeObjectIds(supplierId);
            if (sIds) {
                const matchingHeaders = await StockInHeader.find({ supplier: { $in: sIds } }).lean();
                const matchingItems = await StockInItem.find({ supplier: { $in: sIds } }).lean();
                const headerDocNos = matchingHeaders.map(h => Number(h.docNo)).filter(Boolean);
                const itemHeaderIds = matchingItems.map(i => i.stockInHeaderId).filter(Boolean);
                const headersFromItems = await StockInHeader.find({ _id: { $in: itemHeaderIds } }).lean();
                const itemDocNos = headersFromItems.map(h => Number(h.docNo)).filter(Boolean);
                const allDocNos = Array.from(new Set([...headerDocNos, ...itemDocNos]));
                filter.docNo = { $in: allDocNos };
            }

            const pIds = normalizeObjectIds(productIds || productId);
            if (pIds) {
                filter.productId = { $in: pIds };
            }

            const txns = await InventoryTransaction.find(filter)
                .populate("productId", "name companyName unit type")
                .populate("createdBy", "userName role")
                .sort({ date: -1, createdAt: -1 })
                .lean();

            // Fetch StockInHeaders populated with supplier details
            const headers = await StockInHeader.find({})
                .populate("supplier", "name supplierName companyName")
                .lean();

            const supplierMapByDocNo = new Map();
            const supplierMapByHeaderId = new Map();
            headers.forEach(h => {
                if (h.supplier) {
                    if (h.docNo) supplierMapByDocNo.set(Number(h.docNo), h.supplier);
                    supplierMapByHeaderId.set(String(h._id), h.supplier);
                }
            });

            // Fetch StockInItems with populated supplier for item-level details
            const itemIds = txns.map(t => t.referenceId).filter(Boolean);
            const stockInItems = await StockInItem.find({ _id: { $in: itemIds } })
                .populate("supplier", "name supplierName companyName")
                .lean();
            const itemMap = new Map();
            const itemHeaderMap = new Map();
            stockInItems.forEach(item => {
                itemMap.set(String(item._id), item);
                if (item.stockInHeaderId) {
                    itemHeaderMap.set(String(item._id), String(item.stockInHeaderId));
                }
            });

            const rows = txns.map(t => {
                const qty = Math.abs(t.quantityDelta || 0);
                const price = Number(t.unitCost || t.sellingPrice || 0);

                let suppObj = null;
                let supplierDocNo = '';

                if (t.referenceId) {
                    const item = itemMap.get(String(t.referenceId));
                    if (item) {
                        if (item.supplier) suppObj = item.supplier;
                        if (item.supplierDocNo) supplierDocNo = item.supplierDocNo;
                    }
                }

                if (!suppObj && t.docNo) {
                    suppObj = supplierMapByDocNo.get(Number(t.docNo));
                }
                if (!suppObj && t.referenceId) {
                    const hId = itemHeaderMap.get(String(t.referenceId));
                    if (hId) {
                        suppObj = supplierMapByHeaderId.get(hId);
                    }
                }

                const supplierName = suppObj?.name || suppObj?.supplierName || suppObj?.companyName || 'N/A';
                const supplierFormat = suppObj ? { _id: suppObj._id, name: supplierName } : { name: 'N/A' };

                return {
                    _id: t._id,
                    docNo: t.docNo,
                    supplierDocNo: supplierDocNo,
                    date: t.date || t.createdAt,
                    createdAt: t.createdAt,
                    productId: t.productId,
                    name: t.productId?.name || '',
                    productName: t.productId?.name || '',
                    companyName: t.productId?.companyName || '',
                    unit: t.unit || t.productId?.unit || '',
                    quantity: qty,
                    purchasingPrice: price,
                    unitPrice: price,
                    totalAmount: qty * price,
                    total: qty * price,
                    supplier: supplierFormat,
                    supplierName: supplierName,
                    createdBy: t.createdBy?.userName || 'N/A'
                };
            });

            return res.status(200).json({ msg: "success", result: rows });
        } catch (err) {
            console.error("getStockInReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getStockOutReport(req, res) {
        try {
            const { from, to, startDate, endDate, locationId, productId, productIds, docNo, doctorName } = req.body || {};
            const filter = { transactionType: 'STOCK_OUT' };

            const { start, end } = parseDateRange(startDate, endDate, from, to);
            if (start && end) {
                filter.date = { $gte: start, $lte: end };
            } else if (start) {
                filter.date = { $gte: start };
            } else if (end) {
                filter.date = { $lte: end };
            }

            if (docNo !== undefined && docNo !== null && docNo !== '') {
                filter.docNo = Number(docNo);
            }

            const locIds = normalizeObjectIds(locationId);
            if (locIds) {
                filter.locationId = { $in: locIds };
            }

            const pIds = normalizeObjectIds(productIds || productId);
            if (pIds) {
                filter.productId = { $in: pIds };
            }

            let txns = await InventoryTransaction.find(filter)
                .populate("productId", "name companyName unit type")
                .populate("locationId", "name doctorName trainerName")
                .populate("createdBy", "userName role")
                .sort({ date: -1, createdAt: -1 })
                .lean();

            if (doctorName && doctorName.trim()) {
                const qDoc = doctorName.trim().toLowerCase();
                txns = txns.filter(t => (t.locationId?.doctorName || '').toLowerCase().includes(qDoc) || (t.remarks || '').toLowerCase().includes(qDoc));
            }

            const itemIds = txns.map(t => t.referenceId).filter(Boolean);
            const stockOutItems = itemIds.length > 0
                ? await StockOutItem.find({ _id: { $in: itemIds } }).lean()
                : [];
            const itemMap = new Map();
            stockOutItems.forEach(item => {
                itemMap.set(String(item._id), item);
            });

            const rows = txns.map(t => {
                const qty = Math.abs(t.quantityDelta || 0);
                const locObj = t.locationId || {};
                const stockItem = t.referenceId ? itemMap.get(String(t.referenceId)) : null;

                const itemPrice = Number(stockItem?.sellingPrice !== undefined && stockItem?.sellingPrice !== null && !isNaN(Number(stockItem.sellingPrice)) ? stockItem.sellingPrice : (t.sellingPrice || t.unitCost || 0));
                const price = itemPrice;
                let grossAmount = Math.round((qty * price) * 100) / 100;

                let discountPercentage = 0;
                if (stockItem && stockItem.discountPercentage !== undefined && stockItem.discountPercentage !== null) {
                    discountPercentage = Number(stockItem.discountPercentage);
                }
                if (isNaN(discountPercentage) || discountPercentage < 0) discountPercentage = 0;

                let discountAmount = 0;
                if (discountPercentage > 0) {
                    discountAmount = Math.round((grossAmount * discountPercentage / 100) * 100) / 100;
                } else if (stockItem?.discountAmount !== undefined && stockItem?.discountAmount !== null && Number(stockItem.discountAmount) > 0) {
                    discountAmount = Math.min(grossAmount, Math.round(Number(stockItem.discountAmount) * 100) / 100);
                }

                let netTotal = Math.round((grossAmount - discountAmount) * 100) / 100;

                return {
                    _id: t._id,
                    docNo: t.docNo,
                    date: t.date || t.createdAt,
                    createdAt: t.createdAt,
                    productId: t.productId,
                    name: t.productId?.name || '',
                    productName: t.productId?.name || '',
                    companyName: t.productId?.companyName || '',
                    unit: t.unit || t.productId?.unit || '',
                    quantity: qty,
                    sellingPrice: price,
                    unitPrice: price,
                    grossAmount: grossAmount,
                    grossTotal: grossAmount,
                    itemTotal: grossAmount,
                    discountPercentage: discountPercentage,
                    discountPercent: discountPercentage,
                    discountAmount: discountAmount,
                    netAmount: netTotal,
                    netTotal: netTotal,
                    totalAmount: netTotal,
                    total: netTotal,
                    location: locObj,
                    locationId: locObj._id || null,
                    locationName: locObj.name || '',
                    doctorName: locObj.doctorName || '',
                    trainerName: locObj.trainerName || '',
                    createdBy: t.createdBy?.userName || 'N/A'
                };
            });

            return res.status(200).json({ msg: "success", result: rows });
        } catch (err) {
            console.error("getStockOutReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getMonthlySummarizedReport(req, res) {
        try {
            const txns = await InventoryTransaction.aggregate([
                {
                    $group: {
                        _id: {
                            month: { $month: "$date" },
                            year: { $year: "$date" },
                            type: "$transactionType"
                        },
                        totalQuantity: { $sum: "$quantityDelta" },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { "_id.year": -1, "_id.month": -1 } }
            ]);

            return res.status(200).json({ msg: "success", result: txns });
        } catch (err) {
            console.error("getMonthlySummarizedReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getSummaryReport(req, res) {
        try {
            const { startDate, endDate, locationId } = req.body || {};
            const filter = { transactionType: 'STOCK_OUT' };

            const { start, end } = parseDateRange(startDate, endDate);
            if (start && end) {
                filter.date = { $gte: start, $lte: end };
            } else if (start) {
                filter.date = { $gte: start };
            } else if (end) {
                filter.date = { $lte: end };
            }

            const locIds = normalizeObjectIds(locationId);
            if (locIds) {
                filter.locationId = { $in: locIds };
            }

            const txns = await InventoryTransaction.find(filter)
                .populate("productId", "name companyName unit type")
                .populate("locationId", "name doctorName trainerName")
                .sort({ date: -1, createdAt: -1 })
                .lean();

            const itemIds = txns.map(t => t.referenceId).filter(Boolean);
            const stockOutItems = itemIds.length > 0
                ? await StockOutItem.find({ _id: { $in: itemIds } }).lean()
                : [];
            const itemMap = new Map();
            stockOutItems.forEach(item => {
                itemMap.set(String(item._id), item);
            });

            const locMap = new Map();
            txns.forEach(t => {
                const locObj = t.locationId || {};
                const locKey = String(locObj._id || 'unassigned');
                const locName = locObj.name || 'Unassigned Location';
                const qty = Math.abs(t.quantityDelta || 0);
                const stockItem = t.referenceId ? itemMap.get(String(t.referenceId)) : null;
                const rate = Number(stockItem?.sellingPrice !== undefined && stockItem?.sellingPrice !== null && !isNaN(Number(stockItem.sellingPrice)) ? stockItem.sellingPrice : (t.sellingPrice || t.unitCost || 0));

                const gross = Math.round((qty * rate) * 100) / 100;
                let discPct = Number(stockItem?.discountPercentage || 0);
                if (isNaN(discPct) || discPct < 0) discPct = 0;

                let discAmt = 0;
                if (discPct > 0) {
                    discAmt = Math.round((gross * discPct / 100) * 100) / 100;
                } else if (stockItem?.discountAmount !== undefined && stockItem?.discountAmount !== null && Number(stockItem.discountAmount) > 0) {
                    discAmt = Math.min(gross, Math.round(Number(stockItem.discountAmount) * 100) / 100);
                }

                const netAmt = Math.round((gross - discAmt) * 100) / 100;

                if (!locMap.has(locKey)) {
                    locMap.set(locKey, {
                        _id: locKey,
                        locationId: locKey,
                        locationName: locName,
                        doctorName: locObj.doctorName || '',
                        trainerName: locObj.trainerName || '',
                        totalQuantity: 0,
                        grandTotal: 0
                    });
                }
                const entry = locMap.get(locKey);
                entry.totalQuantity += qty;
                entry.grandTotal = Math.round((entry.grandTotal + netAmt) * 100) / 100;
            });

            const summaryRows = Array.from(locMap.values());
            return res.status(200).json({ msg: "success", result: summaryRows });
        } catch (err) {
            console.error("getSummaryReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getStockAdjustmentHistory(req, res) {
        try {
            const { date: adjustmentDate, docNo, productId } = req.body || {};
            const filter = { transactionType: 'STOCK_ADJUSTMENT' };

            if (docNo !== undefined && docNo !== null && docNo !== '') {
                filter.docNo = Number(docNo);
            }
            if (adjustmentDate) {
                const start = new Date(adjustmentDate);
                start.setHours(0, 0, 0, 0);
                const end = new Date(adjustmentDate);
                end.setHours(23, 59, 59, 999);
                filter.date = { $gte: start, $lte: end };
            }

            const pIds = normalizeObjectIds(productId);
            if (pIds) {
                filter.productId = { $in: pIds };
            }

            const txns = await InventoryTransaction.find(filter)
                .populate("productId", "name companyName unit type")
                .populate("locationId", "name doctorName trainerName")
                .populate("createdBy", "userName role")
                .sort({ date: -1, createdAt: -1 })
                .lean();

            const refIds = txns.map(t => t.referenceId).filter(Boolean);
            const adjItems = refIds.length > 0
                ? await StockAdjustmentItem.find({ _id: { $in: refIds } }).lean()
                : [];
            const adjItemMap = new Map();
            adjItems.forEach(item => adjItemMap.set(String(item._id), item));

            const rows = txns.map((t) => {
                const adjItem = t.referenceId ? adjItemMap.get(String(t.referenceId)) : null;
                const delta = Number(t.quantityDelta || 0);
                const qtyIn = delta > 0 ? delta : 0;
                const qtyOut = delta < 0 ? Math.abs(delta) : 0;

                const purchasePrice = (adjItem && adjItem.purchasePrice !== undefined && adjItem.purchasePrice !== null)
                    ? Number(adjItem.purchasePrice)
                    : (t.purchasePrice !== undefined && t.purchasePrice !== null ? Number(t.purchasePrice) : null);

                const sellingPrice = (adjItem && adjItem.sellingPrice !== undefined && adjItem.sellingPrice !== null)
                    ? Number(adjItem.sellingPrice)
                    : ((adjItem && adjItem.price !== undefined && adjItem.price !== null)
                        ? Number(adjItem.price)
                        : Number(t.sellingPrice || 0));

                const prevSnapshot = adjItem
                    ? (adjItem.currentQty != null ? Number(adjItem.currentQty) : (adjItem.previousQuantity != null ? Number(adjItem.previousQuantity) : (t.previousBalance || 0)))
                    : (t.previousBalance || 0);
                const newSnapshot = adjItem && adjItem.newQuantity != null
                    ? Number(adjItem.newQuantity)
                    : (t.newBalance || 0);

                return {
                    _id: t._id,
                    documentId: adjItem?._id || t.referenceId || t._id,
                    itemIndex: 0,
                    productId: String(t.productId?._id || t.productId || ''),
                    productName: adjItem?.productName || t.productId?.name || '',
                    companyName: adjItem?.companyName || t.productId?.companyName || '',
                    unit: adjItem?.unit || t.productId?.unit || '',
                    adjustmentDate: t.date || t.createdAt,
                    expiry: t.expiry || null,
                    batchNumber: t.batchNumber || '',
                    purchasePrice,
                    sellingPrice,
                    price: sellingPrice,
                    qtyIn,
                    qtyOut,
                    adjustedQuantity: delta,
                    previousStock: prevSnapshot,
                    updatedStock: newSnapshot,
                    docNo: t.docNo,
                    referenceNumber: t.docNo,
                    reason: adjItem?.reason || t.remarks || '',
                    note: adjItem?.reason || t.remarks || '',
                    userName: t.createdBy?.userName || 'N/A'
                };
            });

            return res.status(200).json({ msg: "success", result: rows });
        } catch (err) {
            console.error("getStockAdjustmentHistory error:", err);
            return res.status(500).json({ msg: "error", result: err.message });
        }
    },

    async getAveragePriceReport(req, res) {
        try {
            const DISPOSABLE_TYPES = new Set([
                'disposable', 'b bag', 'catgut', 'surgical suture', 'surgical', 'suture',
                'tube', 'microscope', 'printer', 'machine', 'non strile', 'trimmer',
                'cup', 'cover', 'reader', 'kit', 'abdurtype'
            ]);
            const isDisposableProduct = (p) => {
                const t = (p?.type || '').trim().toLowerCase();
                if (DISPOSABLE_TYPES.has(t)) return true;
                if (!t) {
                    return /syringe|needle|cannula|glove|bandage|cotton|catheter|microchip|blade|gauze|mask|iv set|gel tube|edta tube/i.test(p?.name || '');
                }
                return false;
            };

            const [products, txns, stockOutTxns, allAdjTxns, stockBalances, headers] = await Promise.all([
                Product.find({ isDeleted: { $ne: true } }).sort({ name: 1 }).lean(),
                InventoryTransaction.find({ transactionType: 'STOCK_IN' }).sort({ date: 1, createdAt: 1 }).lean(),
                InventoryTransaction.find({ transactionType: 'STOCK_OUT' }).sort({ date: 1, createdAt: 1 }).lean(),
                InventoryTransaction.find({ transactionType: 'STOCK_ADJUSTMENT' }).sort({ date: 1, createdAt: 1 }).lean(),
                StockBalance.find({}).lean(),
                StockInHeader.find({}).populate("supplier", "name supplierName companyName").lean()
            ]);

            // Determine active report year (explicit req.body.year or latest transaction year, fallback current year)
            const requestedYear = Number(req.body?.year);
            let maxYear = 0;
            [txns, stockOutTxns, allAdjTxns].forEach((arr) => {
                arr.forEach((t) => {
                    const dt = t.date || t.createdAt;
                    if (dt) {
                        const y = new Date(dt).getUTCFullYear();
                        if (!Number.isNaN(y) && y > maxYear) maxYear = y;
                    }
                });
            });
            const reportYear = (!Number.isNaN(requestedYear) && requestedYear >= 2000 && requestedYear <= 2100)
                ? requestedYear
                : (maxYear || new Date().getUTCFullYear());
            const yearStartMs = Date.UTC(reportYear, 0, 1, 0, 0, 0, 0);
            const yearEndMs = Date.UTC(reportYear, 11, 31, 23, 59, 59, 999);

            const supplierMapByDocNo = new Map();
            const supplierMapByHeaderId = new Map();
            headers.forEach(h => {
                if (h.supplier) {
                    if (h.docNo) supplierMapByDocNo.set(Number(h.docNo), h.supplier);
                    supplierMapByHeaderId.set(String(h._id), h.supplier);
                }
            });

            const itemIds = txns.map(t => t.referenceId).filter(Boolean);
            const stockInItems = await StockInItem.find({ _id: { $in: itemIds } })
                .populate("supplier", "name supplierName companyName")
                .lean();
            const itemMap = new Map();
            const itemHeaderMap = new Map();
            stockInItems.forEach(item => {
                itemMap.set(String(item._id), item);
                if (item.stockInHeaderId) {
                    itemHeaderMap.set(String(item._id), String(item.stockInHeaderId));
                }
            });

            const productTotalsMap = new Map();
            const ensureEntry = (pId) => {
                if (!productTotalsMap.has(pId)) {
                    productTotalsMap.set(pId, {
                        totalQty: 0,
                        totalVal: 0,
                        stockInQty: 0,
                        stockInVal: 0,
                        adjustmentQty: 0,
                        adjustmentVal: 0,
                        history: []
                    });
                }
                return productTotalsMap.get(pId);
            };

            // 1. Stock-In Purchase Transactions
            txns.forEach((t) => {
                const pId = String(t.productId);
                const qty = Math.abs(t.quantityDelta || t.quantity || 0);
                if (qty <= 0) return;
                const price = Number(t.unitCost || 0);
                if (Number.isNaN(price) || price < 0) return;

                let suppObj = null;
                if (t.referenceId) {
                    const item = itemMap.get(String(t.referenceId));
                    if (item && item.supplier) suppObj = item.supplier;
                }
                if (!suppObj && t.docNo) {
                    suppObj = supplierMapByDocNo.get(Number(t.docNo));
                }
                if (!suppObj && t.referenceId) {
                    const hId = itemHeaderMap.get(String(t.referenceId));
                    if (hId) suppObj = supplierMapByHeaderId.get(hId);
                }
                const supplierName = suppObj?.name || suppObj?.supplierName || suppObj?.companyName || 'N/A';

                const entry = ensureEntry(pId);
                const lineVal = qty * price;
                entry.totalQty += qty;
                entry.totalVal += lineVal;
                entry.stockInQty += qty;
                entry.stockInVal += lineVal;
                entry.history.push({
                    _id: t._id,
                    source: 'Stock-In',
                    docNo: t.docNo || '',
                    date: t.date || t.createdAt,
                    supplierName,
                    purchasingPrice: price,
                    quantity: qty,
                    totalValue: lineVal
                });
            });

            // 2. Stock Adjustment Purchase Transactions (positive Qty In + valid positive purchasePrice ONLY)
            const adjItems = await StockAdjustmentItem.find({
                quantityDelta: { $gt: 0 },
                purchasePrice: { $ne: null, $gt: 0 }
            })
                .populate("stockAdjustmentId", "docNo date note")
                .sort({ createdAt: 1 })
                .lean();

            const seenAdjItemIds = new Set();
            adjItems.forEach((item) => {
                const pId = String(item.productId);
                const qty = Number(item.quantityDelta || 0);
                const pPrice = Number(item.purchasePrice);
                if (qty <= 0 || Number.isNaN(pPrice) || pPrice <= 0) return;

                seenAdjItemIds.add(String(item._id));
                const header = item.stockAdjustmentId && typeof item.stockAdjustmentId === 'object' ? item.stockAdjustmentId : null;
                const docNo = header?.docNo || '';
                const entry = ensureEntry(pId);
                const lineVal = qty * pPrice;

                entry.totalQty += qty;
                entry.totalVal += lineVal;
                entry.adjustmentQty += qty;
                entry.adjustmentVal += lineVal;
                entry.history.push({
                    _id: `adj_${item._id}`,
                    source: 'Stock Adjustment',
                    docNo,
                    adjustmentDocNo: docNo,
                    date: header?.date || item.createdAt,
                    supplierName: docNo ? `Adjustment #${docNo}` : 'Stock Adjustment',
                    purchasingPrice: pPrice,
                    purchasePrice: pPrice,
                    quantity: qty,
                    totalValue: lineVal,
                    remarks: item.reason || header?.note || ''
                });
            });

            // Fallback for any adjustment transaction without StockAdjustmentItem
            const adjTxnsFallback = await InventoryTransaction.find({
                transactionType: 'STOCK_ADJUSTMENT',
                quantityDelta: { $gt: 0 },
                purchasePrice: { $ne: null, $gt: 0 }
            }).lean();

            adjTxnsFallback.forEach((t) => {
                if (t.referenceId && seenAdjItemIds.has(String(t.referenceId))) return;
                const pId = String(t.productId);
                const qty = Number(t.quantityDelta || 0);
                const pPrice = Number(t.purchasePrice);
                if (qty <= 0 || Number.isNaN(pPrice) || pPrice <= 0) return;

                const entry = ensureEntry(pId);
                const lineVal = qty * pPrice;
                entry.totalQty += qty;
                entry.totalVal += lineVal;
                entry.adjustmentQty += qty;
                entry.adjustmentVal += lineVal;
                entry.history.push({
                    _id: `adj_txn_${t._id}`,
                    source: 'Stock Adjustment',
                    docNo: t.docNo || '',
                    adjustmentDocNo: t.docNo || '',
                    date: t.date || t.createdAt,
                    supplierName: t.docNo ? `Adjustment #${t.docNo}` : 'Stock Adjustment',
                    purchasingPrice: pPrice,
                    purchasePrice: pPrice,
                    quantity: qty,
                    totalValue: lineVal,
                    remarks: t.remarks || ''
                });
            });

            // Group Stock-Out transactions by product for monthly OUT & pre-year opening
            const stockOutByProd = new Map();
            stockOutTxns.forEach((t) => {
                const pId = String(t.productId);
                if (!stockOutByProd.has(pId)) stockOutByProd.set(pId, []);
                stockOutByProd.get(pId).push(t);
            });

            // Group all Stock-Adjustment transactions by product for pre-year opening balance
            const adjByProd = new Map();
            allAdjTxns.forEach((t) => {
                const pId = String(t.productId);
                if (!adjByProd.has(pId)) adjByProd.set(pId, []);
                adjByProd.get(pId).push(t);
            });

            // Group live StockBalances by product for Physical Closing Stock & fallback unit price
            const stockBalByProd = new Map();
            stockBalances.forEach((b) => {
                const pId = String(b.productId);
                if (!stockBalByProd.has(pId)) {
                    stockBalByProd.set(pId, { qty: 0, posVal: 0, posQty: 0, anyPriceSum: 0, anyPriceCount: 0 });
                }
                const sb = stockBalByProd.get(pId);
                const q = Math.max(0, Number(b.quantity || 0));
                const pPrice = Number(b.purchasingPrice || 0);
                sb.qty += q;
                if (q > 0 && pPrice > 0) {
                    sb.posVal += q * pPrice;
                    sb.posQty += q;
                }
                if (pPrice > 0) {
                    sb.anyPriceSum += pPrice;
                    sb.anyPriceCount += 1;
                }
            });

            const rows = products.map((p) => {
                const pId = String(p._id);
                const totals = productTotalsMap.get(pId) || {
                    totalQty: 0,
                    totalVal: 0,
                    stockInQty: 0,
                    stockInVal: 0,
                    adjustmentQty: 0,
                    adjustmentVal: 0,
                    history: []
                };
                const totalQuantity = totals.totalQty;
                const averagePurchasePrice = totalQuantity > 0 ? (totals.totalVal / totalQuantity) : 0;

                totals.history.sort((a, b) => new Date(a.date || 0).getTime() - new Date(b.date || 0).getTime());

                // Compute Opening Stock (strictly before reportYear) & 12 monthly movements within reportYear
                let openingPurchaseQty = 0;
                let openingPurchaseVal = 0;
                const months = Array.from({ length: 12 }, () => ({
                    inQty: 0,
                    inValue: 0,
                    inUnitPrice: 0,
                    outQty: 0,
                    _priceMap: new Map()
                }));

                // Purchase history entries (STOCK_IN + positive priced STOCK_ADJUSTMENT)
                let preYearPurchaseNetQty = 0;
                totals.history.forEach((h) => {
                    const dtMs = h.date ? new Date(h.date).getTime() : NaN;
                    if (Number.isNaN(dtMs)) return;
                    const q = Number(h.quantity || 0);
                    const pPrice = Number(h.purchasingPrice || 0);
                    const val = Number(h.totalValue ?? (q * pPrice));
                    if (dtMs < yearStartMs) {
                        preYearPurchaseNetQty += q;
                        if (q > 0 && pPrice > 0) {
                            openingPurchaseQty += q;
                            openingPurchaseVal += val;
                        }
                    } else if (dtMs <= yearEndMs) {
                        const mIdx = new Date(dtMs).getUTCMonth();
                        if (mIdx >= 0 && mIdx < 12) {
                            months[mIdx].inQty += q;
                            months[mIdx].inValue += val;
                            if (q > 0) {
                                const priceKey = Number(pPrice.toFixed(4));
                                if (!months[mIdx]._priceMap.has(priceKey)) {
                                    months[mIdx]._priceMap.set(priceKey, { unitPrice: pPrice, qty: 0, value: 0 });
                                }
                                const pb = months[mIdx]._priceMap.get(priceKey);
                                pb.qty += q;
                                pb.value += val;
                            }
                        }
                    }
                });

                // Unpriced adjustments before reportYear (for accurate net opening qty)
                let preYearUnpricedAdjNet = 0;
                (adjByProd.get(pId) || []).forEach((t) => {
                    const dt = t.date || t.createdAt;
                    const dtMs = dt ? new Date(dt).getTime() : NaN;
                    if (Number.isNaN(dtMs) || dtMs >= yearStartMs) return;
                    const delta = Number(t.quantityDelta || 0);
                    const hasValidPrice = delta > 0 && t.purchasePrice != null && Number(t.purchasePrice) > 0;
                    if (!hasValidPrice) {
                        preYearUnpricedAdjNet += delta;
                    }
                });

                // Stock-Out movements before & within reportYear
                let preYearOutQty = 0;
                (stockOutByProd.get(pId) || []).forEach((t) => {
                    const dt = t.date || t.createdAt;
                    const dtMs = dt ? new Date(dt).getTime() : NaN;
                    if (Number.isNaN(dtMs)) return;
                    const outQ = Math.abs(Number(t.quantityDelta || 0));
                    if (dtMs < yearStartMs) {
                        preYearOutQty += outQ;
                    } else if (dtMs <= yearEndMs) {
                        const mIdx = new Date(dtMs).getUTCMonth();
                        if (mIdx >= 0 && mIdx < 12) {
                            months[mIdx].outQty += outQ;
                        }
                    }
                });

                const openingQty = Math.max(0, preYearPurchaseNetQty + preYearUnpricedAdjNet - preYearOutQty);
                const openingUnitPrice = openingPurchaseQty > 0 ? (openingPurchaseVal / openingPurchaseQty) : 0;

                let yearInQty = 0;
                let yearInVal = 0;
                let yearOutQty = 0;
                const cleanMonths = months.map((m) => {
                    const inUnitPrice = m.inQty > 0 ? (m.inValue / m.inQty) : 0;
                    yearInQty += m.inQty;
                    yearInVal += m.inValue;
                    yearOutQty += m.outQty;
                    return {
                        inQty: m.inQty,
                        inValue: m.inValue,
                        inUnitPrice,
                        outQty: m.outQty,
                        priceBreakdown: Array.from(m._priceMap.values())
                    };
                });

                const calculatedClosingQty = openingQty + yearInQty - yearOutQty;
                const yearWeightedAvg = yearInQty > 0 ? (yearInVal / yearInQty) : averagePurchasePrice;

                const sb = stockBalByProd.get(pId);
                const physicalClosingQty = sb ? sb.qty : 0;
                const fallbackUnitPrice = sb
                    ? (sb.posQty > 0 ? (sb.posVal / sb.posQty) : (sb.anyPriceCount > 0 ? (sb.anyPriceSum / sb.anyPriceCount) : openingUnitPrice))
                    : openingUnitPrice;
                const physicalUnitPrice = yearWeightedAvg > 0 ? yearWeightedAvg : fallbackUnitPrice;
                const category = isDisposableProduct(p) ? 'DISPOSABLE' : 'DRUGS';

                return {
                    _id: p._id,
                    productName: p.name || '',
                    companyName: p.companyName || '',
                    type: p.type || '',
                    unit: p.unit || '',
                    category,
                    totalQuantity,
                    stockInQuantity: totals.stockInQty,
                    adjustmentQuantity: totals.adjustmentQty,
                    stockInPurchaseValue: totals.stockInVal,
                    adjustmentPurchaseValue: totals.adjustmentVal,
                    averagePurchasePrice: Number(averagePurchasePrice.toFixed(2)),
                    exactAveragePrice: averagePurchasePrice,
                    totalPurchaseValue: Number(totals.totalVal.toFixed(2)),
                    exactTotalPurchaseValue: totals.totalVal,
                    history: totals.history,
                    valuation: {
                        reportYear,
                        category,
                        openingQty,
                        openingUnitPrice,
                        months: cleanMonths,
                        calculatedClosingQty,
                        weightedAveragePrice: yearWeightedAvg,
                        physicalClosingQty,
                        physicalUnitPrice,
                        fallbackUnitPrice
                    }
                };
            });

            return res.status(200).json({ msg: "success", result: rows });
        } catch (err) {
            console.error("getAveragePriceReport error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }
};

module.exports = reportController;
