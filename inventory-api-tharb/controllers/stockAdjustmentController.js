const mongoose = require('mongoose');
const StockBalance = require("../models/StockBalanceModule");
const InventoryTransaction = require("../models/InventoryTransactionModule");
const StockAdjustmentHeader = require("../models/StockAdjustmentHeaderModule");
const StockAdjustmentItem = require("../models/StockAdjustmentItemModule");
const Product = require("../models/ProductModule");
const Sequence = require("../models/SequenceModule");
const recalculateRunningBalances = require("../utils/recalculateRunningBalances");
const moment = require('moment');
const { normalizeExpiryDate } = require("../utils/stockBalanceHelper");

const normalizeExpiry = (expiry) => normalizeExpiryDate(expiry) || (expiry ? new Date(expiry) : null);

const parseOptionalPrice = (val) => {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isNaN(num) ? NaN : num;
};

const getItemSellingPriceInput = (item) => {
    if (item.sellingPrice !== undefined && item.sellingPrice !== null && item.sellingPrice !== '') {
        return item.sellingPrice;
    }
    return item.price;
};

const findMatchingStockBalancesByExpiry = async (productId, requestedExpiry, locationId = null, session = null) => {
    const filter = {
        productId: new mongoose.Types.ObjectId(String(productId))
    };
    if (locationId) {
        filter.locationId = new mongoose.Types.ObjectId(String(locationId));
    }
    if (requestedExpiry) {
        const start = new Date(requestedExpiry);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(requestedExpiry);
        end.setUTCHours(23, 59, 59, 999);
        filter.expiry = { $gte: start, $lte: end };
    } else {
        filter.expiry = { $in: [null, undefined] };
    }

    let query = StockBalance.find(filter);
    if (session) query = query.session(session);
    return await query;
};

const getNextAdjustmentDocNo = async (session = null) => {
    let query = StockAdjustmentHeader.findOne({ docNo: { $exists: true, $ne: null } }).sort({ docNo: -1 });
    if (session) query = query.session(session);
    const maxHeader = await query.lean();

    let maxDocNo = 0;
    if (maxHeader && maxHeader.docNo !== undefined && maxHeader.docNo !== null) {
        const num = Number(maxHeader.docNo);
        if (!isNaN(num)) {
            maxDocNo = num;
        }
    }

    const nextDocNo = maxDocNo + 1;

    try {
        await Sequence.findOneAndUpdate(
            { _id: "stockAdjustmentDocument" },
            { $set: { seq: nextDocNo } },
            { upsert: true, session }
        );
    } catch (e) {
        console.error("Error updating Sequence for stockAdjustmentDocument:", e);
    }

    return nextDocNo;
};

const getExpiryDupKey = (requiresExpiry, normalizedExp) => {
    if (!requiresExpiry) return 'no-expiry';
    if (!normalizedExp || Number.isNaN(normalizedExp.getTime())) return 'invalid';
    return normalizedExp.toISOString().slice(0, 10);
};

const validateAdjustmentItems = async (items, session = null, { isUpdate = false, existingItemMap = null } = {}) => {
    const backendErrors = [];
    const validatedMeta = [];

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const rowNum = i + 1;
        const productId = item.productId ? String(item.productId) : "";
        const delta = Number(item.quantityDelta);
        const requestedExpiry = normalizeExpiry(item.expiry);

        if (!productId) {
            backendErrors.push(`Row ${rowNum}: Product Name is required.`);
            continue;
        }

        if (!delta || delta === 0) {
            backendErrors.push(`Row ${rowNum}: Either Quantity In or Quantity Out is required.`);
        }

        const parsedPurchase = parseOptionalPrice(item.purchasePrice);
        if (parsedPurchase !== null && (Number.isNaN(parsedPurchase) || parsedPurchase < 0)) {
            backendErrors.push(`Row ${rowNum}: Purchase Price cannot be negative or invalid.`);
        }

        const rawSelling = getItemSellingPriceInput(item);
        const parsedSelling = parseOptionalPrice(rawSelling);
        if (parsedSelling !== null && (Number.isNaN(parsedSelling) || parsedSelling < 0)) {
            backendErrors.push(`Row ${rowNum}: Selling Price cannot be negative or invalid.`);
        }

        const product = await Product.findById(productId).session(session);
        if (!product) {
            backendErrors.push(`Row ${rowNum}: Product not found.`);
            continue;
        }

        const requiresExpiry = product.requiresExpiry !== false;
        if (requiresExpiry) {
            if (!requestedExpiry || Number.isNaN(requestedExpiry.getTime())) {
                backendErrors.push(`Row ${rowNum}: Expiry Date is required.`);
            }
        }

        const expKey = getExpiryDupKey(requiresExpiry, requestedExpiry);
        let isPreservedExisting = false;
        if (isUpdate && existingItemMap && item._id && existingItemMap.has(String(item._id))) {
            const existing = existingItemMap.get(String(item._id));
            const existingNormExp = normalizeExpiry(existing.expiry);
            const existingExpKey = getExpiryDupKey(requiresExpiry, existingNormExp);
            if (String(existing.productId) === productId && existingExpKey === expKey) {
                isPreservedExisting = true;
            }
        }

        validatedMeta.push({
            rowNum,
            productId,
            productName: product.name || item.productName || "Product",
            requiresExpiry,
            requestedExpiry,
            expKey,
            isPreservedExisting
        });
    }

    // Two-pass duplicate check:
    // 1) Allow existing persisted duplicates without error;
    // 2) Reject any new entry (or newly modified product/expiry) that duplicates another entry.
    const seenProductExpiries = new Map();

    for (const meta of validatedMeta) {
        if (!meta.isPreservedExisting || meta.expKey === 'invalid') continue;
        const key = `${meta.productId}__${meta.expKey}`;
        if (!seenProductExpiries.has(key)) {
            seenProductExpiries.set(key, meta.rowNum);
        }
    }

    for (const meta of validatedMeta) {
        if (meta.isPreservedExisting || meta.expKey === 'invalid') continue;
        const key = `${meta.productId}__${meta.expKey}`;
        if (seenProductExpiries.has(key)) {
            const prevRow = seenProductExpiries.get(key);
            const expLabel = meta.requiresExpiry && meta.requestedExpiry
                ? moment.utc(meta.requestedExpiry).format('DD/MM/YYYY')
                : 'No Expiry';
            backendErrors.push(
                `Row ${meta.rowNum}: Duplicate entry for "${meta.productName}" with expiry ${expLabel}. Row ${prevRow} already has this product and expiry.`
            );
        } else {
            seenProductExpiries.set(key, meta.rowNum);
        }
    }

    if (backendErrors.length > 0) {
        throw new Error(backendErrors.join("\n"));
    }
};

const applySingleAdjustmentLine = async ({ item, reqUser, docNo, note, locationId, session = null }) => {
    const { productId } = item;
    const delta = Number(item.quantityDelta);
    const requestedExpiry = normalizeExpiry(item.expiry);
    const parsedPurchase = parseOptionalPrice(item.purchasePrice);
    const purchasePrice = (parsedPurchase !== null && !Number.isNaN(parsedPurchase)) ? parsedPurchase : null;
    const rawSelling = getItemSellingPriceInput(item);
    const parsedSelling = parseOptionalPrice(rawSelling);
    const enteredSellingPrice = (parsedSelling !== null && !Number.isNaN(parsedSelling)) ? parsedSelling : 0;
    const reason = item.reason || note || (delta > 0 ? "Stock adjustment (in)" : "Stock adjustment (out)");

    const product = await Product.findById(productId).session(session);
    if (!product) throw new Error("Product not found for adjustment");

    // Match inventory records strictly by Product ID + Expiry Date (no batch dependency)
    const balances = await findMatchingStockBalancesByExpiry(productId, requestedExpiry, locationId, session);
    const previousBalance = balances.reduce((sum, b) => sum + (Number(b.quantity) || 0), 0);
    const newBalance = previousBalance + delta;
    const productSellingPrice = Number(product.sellingPrice || 0);
    const effectiveSellingPrice = enteredSellingPrice > 0 ? enteredSellingPrice : productSellingPrice;

    if (balances.length === 0) {
        const newBalanceDoc = new StockBalance({
            productId: new mongoose.Types.ObjectId(String(productId)),
            locationId: locationId ? new mongoose.Types.ObjectId(String(locationId)) : null,
            batchNumber: "",
            expiry: requestedExpiry,
            quantity: Math.max(0, newBalance),
            // Never overwrite Stock-In purchasing price from Stock Adjustment
            purchasingPrice: 0,
            sellingPrice: effectiveSellingPrice
        });
        await newBalanceDoc.save(session ? { session } : {});
    } else if (balances.length === 1) {
        const balanceDoc = balances[0];
        balanceDoc.quantity = Math.max(0, newBalance);
        balanceDoc.batchNumber = "";
        if (requestedExpiry) balanceDoc.expiry = requestedExpiry;
        // Never overwrite balanceDoc.purchasingPrice (Stock-In price is independent)
        if (enteredSellingPrice > 0) {
            balanceDoc.sellingPrice = enteredSellingPrice;
        } else if (productSellingPrice > 0) {
            balanceDoc.sellingPrice = productSellingPrice;
        }
        await balanceDoc.save(session ? { session } : {});
    } else {
        // If multiple inventory records exist for the same product and expiry date,
        // consolidate quantities into the primary record and remove redundant duplicates
        balances.sort((a, b) => (Number(b.quantity) || 0) - (Number(a.quantity) || 0));
        const primary = balances[0];
        primary.quantity = Math.max(0, newBalance);
        primary.batchNumber = "";
        if (requestedExpiry) primary.expiry = requestedExpiry;
        if (enteredSellingPrice > 0) {
            primary.sellingPrice = enteredSellingPrice;
        } else if (productSellingPrice > 0) {
            primary.sellingPrice = productSellingPrice;
        }
        await primary.save(session ? { session } : {});

        const duplicateIds = balances.slice(1).map(b => b._id);
        await StockBalance.deleteMany({ _id: { $in: duplicateIds } }, session ? { session } : {});
    }

    return {
        productId,
        productName: product.name,
        companyName: product.companyName || "",
        type: product.type || "",
        unit: product.unit || "",
        requiresExpiry: product.requiresExpiry !== false,
        expiry: requestedExpiry,
        batchNumber: "",
        purchasePrice,
        sellingPrice: effectiveSellingPrice,
        price: effectiveSellingPrice,
        quantityDelta: delta,
        currentQty: previousBalance,
        previousQuantity: previousBalance,
        newQuantity: Math.max(0, newBalance),
        runningBalance: Math.max(0, newBalance),
        reason
    };
};

class stockAdjustmentController {

    async getStockAdjustmentDocNo(req, res) {
        try {
            const nextDocNo = await getNextAdjustmentDocNo();
            return res.status(200).json({ msg: "success", result: [{ docNo: nextDocNo }] });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }

    async getAdjustmentDocuments(req, res) {
        try {
            const headers = await StockAdjustmentHeader.find()
                .populate("createdBy", "userName role")
                .sort({ docNo: -1 })
                .lean();

            const docs = await Promise.all(headers.map(async (h) => {
                let items = await StockAdjustmentItem.find({ stockAdjustmentId: h._id }).lean();
                if ((!items || items.length === 0) && h.docNo) {
                    const txns = await InventoryTransaction.find({
                        docNo: h.docNo,
                        transactionType: "STOCK_ADJUSTMENT"
                    }).lean();
                    if (txns && txns.length > 0) items = txns;
                }
                let totalQtyAdjusted = 0;
                (items || []).forEach(i => {
                    totalQtyAdjusted += Math.abs(i.quantityDelta || 0);
                });
                return {
                    _id: h._id,
                    docNo: h.docNo,
                    date: h.date,
                    note: h.note || "",
                    createdBy: h.createdBy?.userName || "admin",
                    itemCount: (items || []).length,
                    totalQtyAdjusted
                };
            }));

            return res.status(200).json({ msg: "success", result: docs });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }

    async createAdjustmentDocument(req, res) {
        const executeUpdate = async (session) => {
            const { date, note, items, locationId } = req.body || {};
            if (!Array.isArray(items) || items.length === 0) {
                throw new Error("items are required");
            }

            await validateAdjustmentItems(items, session);

            const parsedDocNo = await getNextAdjustmentDocNo();

            const headerArr = await StockAdjustmentHeader.create(
                [{
                    docNo: parsedDocNo,
                    date: date ? new Date(date) : new Date(),
                    note: note || "",
                    locationId: locationId || null,
                    createdBy: req.user?._id || null,
                    createdByRole: req.user?.role || "user"
                }],
                session ? { session } : {}
            );
            const headerDoc = headerArr[0];

            const batchSize = 500;
            const appliedItems = [];
            const affectedProductIds = new Set();

            for (let i = 0; i < items.length; i += batchSize) {
                const batch = items.slice(i, i + batchSize);

                for (const item of batch) {
                    affectedProductIds.add(String(item.productId));
                    const applied = await applySingleAdjustmentLine({
                        item,
                        reqUser: req.user,
                        docNo: parsedDocNo,
                        note,
                        locationId,
                        session
                    });

                    const adjItem = new StockAdjustmentItem({
                        stockAdjustmentId: headerDoc._id,
                        productId: applied.productId,
                        productName: applied.productName || "",
                        companyName: applied.companyName || "",
                        type: applied.type || "",
                        unit: applied.unit || "",
                        expiry: applied.expiry,
                        batchNumber: applied.batchNumber,
                        purchasePrice: applied.purchasePrice,
                        sellingPrice: applied.sellingPrice,
                        price: applied.sellingPrice,
                        quantityDelta: applied.quantityDelta,
                        currentQty: applied.currentQty ?? applied.previousQuantity,
                        previousQuantity: applied.previousQuantity,
                        newQuantity: applied.newQuantity,
                        runningBalance: applied.runningBalance,
                        reason: applied.reason
                    });
                    await adjItem.save(session ? { session } : {});

                    const txn = new InventoryTransaction({
                        productId: applied.productId,
                        locationId: locationId || null,
                        batchNumber: applied.batchNumber,
                        expiry: applied.expiry,
                        quantityDelta: applied.quantityDelta,
                        previousBalance: applied.previousQuantity,
                        newBalance: applied.newQuantity,
                        unitCost: applied.purchasePrice != null ? applied.purchasePrice : 0,
                        purchasePrice: applied.purchasePrice,
                        sellingPrice: applied.sellingPrice,
                        transactionType: "STOCK_ADJUSTMENT",
                        referenceType: "StockAdjustment",
                        referenceId: adjItem._id,
                        docNo: parsedDocNo,
                        createdBy: req.user?._id,
                        date: date ? new Date(date) : new Date(),
                        remarks: applied.reason
                    });
                    await txn.save(session ? { session } : {});

                    appliedItems.push({
                        ...applied,
                        _id: adjItem._id
                    });
                }
            }

            for (const pid of affectedProductIds) {
                await recalculateRunningBalances(pid, session);
            }

            return {
                assignedDocNo: parsedDocNo,
                result: {
                    ...headerDoc.toObject(),
                    items: appliedItems
                }
            };
        };

        try {
            const session = await mongoose.startSession();
            let useTransaction = true;
            try {
                session.startTransaction();
            } catch (e) {
                useTransaction = false;
                session.endSession();
            }

            if (useTransaction) {
                try {
                    const updateRes = await executeUpdate(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({
                        msg: "success",
                        assignedDocNo: updateRes.assignedDocNo,
                        result: updateRes.result
                    });
                } catch (txError) {
                    await session.abortTransaction();
                    session.endSession();

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        console.warn('⚠️ MongoDB transaction unsupported. Retrying without transaction.');
                        const updateRes = await executeUpdate(null);
                        return res.status(200).json({
                            msg: "success",
                            assignedDocNo: updateRes.assignedDocNo,
                            result: updateRes.result
                        });
                    } else {
                        throw txError;
                    }
                }
            } else {
                const updateRes = await executeUpdate(null);
                return res.status(200).json({
                    msg: "success",
                    assignedDocNo: updateRes.assignedDocNo,
                    result: updateRes.result
                });
            }
        } catch (err) {
            console.error("Bulk stock adjustment failed:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }

    async updateAdjustmentDocument(req, res) {
        const executeUpdate = async (session) => {
            const { docNo, date, note, items, locationId } = req.body || {};
            if (!docNo) throw new Error("Document number (docNo) is required");
            if (!Array.isArray(items)) throw new Error("items must be an array");

            const headerDoc = await StockAdjustmentHeader.findOne({ docNo: Number(docNo) }).session(session);
            if (!headerDoc) throw new Error(`Stock Adjustment Document #${docNo} not found`);

            const existingItems = await StockAdjustmentItem.find({ stockAdjustmentId: headerDoc._id }).session(session);
            const existingItemMap = new Map();
            existingItems.forEach(i => existingItemMap.set(String(i._id), i));

            // If historical doc came from InventoryTransaction fallback without StockAdjustmentItem docs, include those too for duplicate identity check
            const dupCheckMap = new Map(existingItemMap);
            if (existingItems.length === 0) {
                const legacyTxns = await InventoryTransaction.find({
                    docNo: headerDoc.docNo,
                    transactionType: "STOCK_ADJUSTMENT"
                }).session(session).lean();
                legacyTxns.forEach(t => dupCheckMap.set(String(t._id), t));
            }

            await validateAdjustmentItems(items, session, { isUpdate: true, existingItemMap: dupCheckMap });

            if (date) headerDoc.date = new Date(date);
            if (note !== undefined) headerDoc.note = note;
            if (locationId !== undefined) headerDoc.locationId = locationId || null;
            await headerDoc.save(session ? { session } : {});

            const payloadItemIds = new Set(items.filter(i => i._id).map(i => String(i._id)));

            const affectedProductIds = new Set();

            // 1. Delete items not present in payload
            for (const [idStr, oldItem] of existingItemMap.entries()) {
                if (!payloadItemIds.has(idStr)) {
                    affectedProductIds.add(String(oldItem.productId));
                    await InventoryTransaction.deleteMany(
                        { referenceType: "StockAdjustment", referenceId: oldItem._id },
                        session ? { session } : {}
                    );
                    await StockAdjustmentItem.deleteOne({ _id: oldItem._id }, session ? { session } : {});
                }
            }

            // 2. Insert or update payload items
            const appliedItems = [];
            for (const item of items) {
                const productId = String(item.productId);
                const delta = Number(item.quantityDelta);
                const requestedExpiry = normalizeExpiry(item.expiry);
                const parsedPurchase = parseOptionalPrice(item.purchasePrice);
                const purchasePrice = (parsedPurchase !== null && !Number.isNaN(parsedPurchase)) ? parsedPurchase : null;
                const rawSelling = getItemSellingPriceInput(item);
                const parsedSelling = parseOptionalPrice(rawSelling);
                const sellingPriceInput = (parsedSelling !== null && !Number.isNaN(parsedSelling)) ? parsedSelling : null;
                const reason = item.reason || note || (delta > 0 ? "Stock adjustment (in)" : "Stock adjustment (out)");

                affectedProductIds.add(productId);

                // Fetch current balances for this product & expiry
                const balances = await findMatchingStockBalancesByExpiry(productId, requestedExpiry, locationId, session);
                const currentBal = balances.reduce((s, b) => s + (Number(b.quantity) || 0), 0);

                let adjItem;
                const prod = await Product.findById(productId).session(session);
                const effectiveSelling = sellingPriceInput !== null
                    ? sellingPriceInput
                    : Number(prod?.sellingPrice || 0);

                if (item._id && existingItemMap.has(String(item._id))) {
                    adjItem = existingItemMap.get(String(item._id));
                    const oldDelta = Number(adjItem.quantityDelta || 0);
                    const oldSelling = (adjItem.sellingPrice !== undefined && adjItem.sellingPrice !== null)
                        ? Number(adjItem.sellingPrice)
                        : Number(adjItem.price || 0);
                    const finalSelling = sellingPriceInput !== null ? sellingPriceInput : oldSelling;

                    // Preserve the original historical Current Qty snapshot unless product or expiry changed
                    const oldExpIso = adjItem.expiry ? moment.utc(adjItem.expiry).format('YYYY-MM-DD') : '';
                    const newExpIso = requestedExpiry ? moment.utc(requestedExpiry).format('YYYY-MM-DD') : '';
                    const sameProductAndExpiry = String(adjItem.productId) === productId && oldExpIso === newExpIso;
                    const storedSnapshot = adjItem.currentQty != null
                        ? Number(adjItem.currentQty)
                        : (adjItem.previousQuantity != null ? Number(adjItem.previousQuantity) : (currentBal - oldDelta));
                    const prevQty = sameProductAndExpiry ? storedSnapshot : currentBal;
                    const newQty = (sameProductAndExpiry && oldDelta === delta && adjItem.newQuantity != null)
                        ? Number(adjItem.newQuantity)
                        : Math.max(0, prevQty + delta);

                    adjItem.productId = productId;
                    adjItem.productName = prod?.name || adjItem.productName || item.productName || "";
                    adjItem.companyName = prod?.companyName || adjItem.companyName || item.companyName || "";
                    adjItem.type = prod?.type || adjItem.type || item.type || "";
                    adjItem.unit = prod?.unit || adjItem.unit || item.unit || "";
                    adjItem.expiry = requestedExpiry;
                    adjItem.batchNumber = "";
                    adjItem.purchasePrice = purchasePrice;
                    adjItem.sellingPrice = finalSelling;
                    adjItem.price = finalSelling;
                    adjItem.quantityDelta = delta;
                    adjItem.currentQty = prevQty;
                    adjItem.previousQuantity = prevQty;
                    adjItem.newQuantity = newQty;
                    adjItem.runningBalance = newQty;
                    adjItem.reason = reason;
                    await adjItem.save(session ? { session } : {});

                    let txn = await InventoryTransaction.findOne({ referenceType: "StockAdjustment", referenceId: adjItem._id }).session(session);
                    if (txn) {
                        txn.productId = productId;
                        txn.locationId = locationId || null;
                        txn.batchNumber = "";
                        txn.expiry = requestedExpiry;
                        txn.quantityDelta = delta;
                        txn.previousBalance = prevQty;
                        txn.newBalance = newQty;
                        txn.unitCost = purchasePrice != null ? purchasePrice : 0;
                        txn.purchasePrice = purchasePrice;
                        txn.sellingPrice = finalSelling;
                        txn.date = date ? new Date(date) : headerDoc.date;
                        txn.remarks = reason;
                        await txn.save(session ? { session } : {});
                    } else {
                        txn = new InventoryTransaction({
                            productId,
                            locationId: locationId || null,
                            batchNumber: "",
                            expiry: requestedExpiry,
                            quantityDelta: delta,
                            previousBalance: prevQty,
                            newBalance: newQty,
                            unitCost: purchasePrice != null ? purchasePrice : 0,
                            purchasePrice,
                            sellingPrice: finalSelling,
                            transactionType: "STOCK_ADJUSTMENT",
                            referenceType: "StockAdjustment",
                            referenceId: adjItem._id,
                            docNo: headerDoc.docNo,
                            createdBy: req.user?._id,
                            date: date ? new Date(date) : headerDoc.date,
                            remarks: reason
                        });
                        await txn.save(session ? { session } : {});
                    }
                } else {
                    let legacyTxn = null;
                    if (item._id) {
                        legacyTxn = await InventoryTransaction.findOne({
                            _id: item._id,
                            transactionType: "STOCK_ADJUSTMENT"
                        }).session(session).lean();
                    }
                    const newExpIso = requestedExpiry ? moment.utc(requestedExpiry).format('YYYY-MM-DD') : '';
                    const legacyExpIso = legacyTxn?.expiry ? moment.utc(legacyTxn.expiry).format('YYYY-MM-DD') : '';
                    const matchesLegacySnapshot = legacyTxn &&
                        String(legacyTxn.productId) === productId &&
                        legacyExpIso === newExpIso &&
                        legacyTxn.previousBalance != null;

                    const prevQty = matchesLegacySnapshot ? Number(legacyTxn.previousBalance) : currentBal;
                    const newQty = Math.max(0, prevQty + delta);

                    adjItem = new StockAdjustmentItem({
                        stockAdjustmentId: headerDoc._id,
                        productId,
                        productName: prod?.name || item.productName || "",
                        companyName: prod?.companyName || item.companyName || "",
                        type: prod?.type || item.type || "",
                        unit: prod?.unit || item.unit || "",
                        expiry: requestedExpiry,
                        batchNumber: "",
                        purchasePrice,
                        sellingPrice: effectiveSelling,
                        price: effectiveSelling,
                        quantityDelta: delta,
                        currentQty: prevQty,
                        previousQuantity: prevQty,
                        newQuantity: newQty,
                        runningBalance: newQty,
                        reason
                    });
                    await adjItem.save(session ? { session } : {});

                    // Avoid orphan duplicate txn if this payload came from a transaction-fallback row
                    if (item._id) {
                        await InventoryTransaction.deleteMany(
                            { _id: item._id, transactionType: "STOCK_ADJUSTMENT" },
                            session ? { session } : {}
                        );
                    }

                    const txn = new InventoryTransaction({
                        productId,
                        locationId: locationId || null,
                        batchNumber: "",
                        expiry: requestedExpiry,
                        quantityDelta: delta,
                        previousBalance: prevQty,
                        newBalance: newQty,
                        unitCost: purchasePrice != null ? purchasePrice : 0,
                        purchasePrice,
                        sellingPrice: effectiveSelling,
                        transactionType: "STOCK_ADJUSTMENT",
                        referenceType: "StockAdjustment",
                        referenceId: adjItem._id,
                        docNo: headerDoc.docNo,
                        createdBy: req.user?._id,
                        date: date ? new Date(date) : headerDoc.date,
                        remarks: reason
                    });
                    await txn.save(session ? { session } : {});
                }

                appliedItems.push(adjItem);
            }

            // 3. Recalculate running balances and stock balance for all affected products
            // Note: Do NOT overwrite StockAdjustmentItem.currentQty / previousQuantity / newQuantity
            // with product-wide InventoryTransaction running balances; each StockAdjustmentItem retains
            // its expiry-wise historical snapshot from when the adjustment entry was created.
            for (const pid of affectedProductIds) {
                await recalculateRunningBalances(pid, session);
            }

            return {
                assignedDocNo: headerDoc.docNo,
                result: {
                    ...headerDoc.toObject(),
                    items: appliedItems
                }
            };
        };

        try {
            const session = await mongoose.startSession();
            let useTransaction = true;
            try {
                session.startTransaction();
            } catch (e) {
                useTransaction = false;
                session.endSession();
            }

            if (useTransaction) {
                try {
                    const updateRes = await executeUpdate(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({
                        msg: "success",
                        assignedDocNo: updateRes.assignedDocNo,
                        result: updateRes.result
                    });
                } catch (txError) {
                    await session.abortTransaction();
                    session.endSession();

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        console.warn('⚠️ MongoDB transaction unsupported. Retrying without transaction.');
                        const updateRes = await executeUpdate(null);
                        return res.status(200).json({
                            msg: "success",
                            assignedDocNo: updateRes.assignedDocNo,
                            result: updateRes.result
                        });
                    } else {
                        throw txError;
                    }
                }
            } else {
                const updateRes = await executeUpdate(null);
                return res.status(200).json({
                    msg: "success",
                    assignedDocNo: updateRes.assignedDocNo,
                    result: updateRes.result
                });
            }
        } catch (err) {
            console.error("Update stock adjustment document failed:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }

    async createStockAdjustment(req, res) {
        return this.createAdjustmentDocument(req, res);
    }

    async adjustStock(req, res) {
        return this.createAdjustmentDocument(req, res);
    }

    async updateStockInAdjustment(req, res) {
        return res.status(200).json({ msg: "success" });
    }

    async updateStockOutAdjustment(req, res) {
        return res.status(200).json({ msg: "success" });
    }

    async updateAdjustmentItem(req, res) {
        try {
            const {
                documentId,
                quantityDelta,
                expiry,
                reason,
                purchasePrice,
                sellingPrice,
                price
            } = req.body || {};

            if (!documentId) {
                return res.status(400).json({ msg: "error", error: "documentId is required" });
            }

            let adjItem = await StockAdjustmentItem.findById(documentId);
            let txn = adjItem
                ? await InventoryTransaction.findOne({ referenceType: "StockAdjustment", referenceId: adjItem._id })
                : await InventoryTransaction.findById(documentId);

            if (!adjItem && !txn) {
                return res.status(404).json({ msg: "error", error: "Adjustment record not found" });
            }

            const delta = Number(quantityDelta);
            if (!delta || delta === 0 || Number.isNaN(delta)) {
                return res.status(400).json({ msg: "error", error: "Quantity must be a valid non-zero number" });
            }

            const parsedPurchase = parseOptionalPrice(purchasePrice);
            if (parsedPurchase !== null && (Number.isNaN(parsedPurchase) || parsedPurchase < 0)) {
                return res.status(400).json({ msg: "error", error: "Purchase Price cannot be negative or invalid" });
            }

            const rawSelling = sellingPrice !== undefined && sellingPrice !== null && sellingPrice !== '' ? sellingPrice : price;
            const parsedSelling = parseOptionalPrice(rawSelling);
            if (parsedSelling !== null && (Number.isNaN(parsedSelling) || parsedSelling < 0)) {
                return res.status(400).json({ msg: "error", error: "Selling Price cannot be negative or invalid" });
            }

            const normalizedExp = expiry !== undefined ? normalizeExpiry(expiry) : (adjItem?.expiry ?? txn?.expiry ?? null);
            const productId = String(adjItem?.productId || txn?.productId);

            if (adjItem) {
                const oldSelling = adjItem.sellingPrice != null ? Number(adjItem.sellingPrice) : Number(adjItem.price || 0);
                const finalSelling = parsedSelling !== null ? parsedSelling : oldSelling;
                const prevSnapshot = adjItem.currentQty != null
                    ? Number(adjItem.currentQty)
                    : (adjItem.previousQuantity != null ? Number(adjItem.previousQuantity) : 0);
                const updatedNewQty = Math.max(0, prevSnapshot + delta);

                adjItem.quantityDelta = delta;
                adjItem.currentQty = prevSnapshot;
                adjItem.previousQuantity = prevSnapshot;
                adjItem.newQuantity = updatedNewQty;
                adjItem.runningBalance = updatedNewQty;
                adjItem.expiry = normalizedExp;
                if (purchasePrice !== undefined) adjItem.purchasePrice = parsedPurchase;
                adjItem.sellingPrice = finalSelling;
                adjItem.price = finalSelling;
                if (reason !== undefined) adjItem.reason = reason;
                await adjItem.save();
            }

            if (txn) {
                const oldSelling = Number(txn.sellingPrice || 0);
                const finalSelling = parsedSelling !== null ? parsedSelling : oldSelling;
                txn.quantityDelta = delta;
                txn.expiry = normalizedExp;
                if (purchasePrice !== undefined) {
                    txn.purchasePrice = parsedPurchase;
                    txn.unitCost = parsedPurchase != null ? parsedPurchase : 0;
                }
                txn.sellingPrice = finalSelling;
                if (reason !== undefined) txn.remarks = reason;
                await txn.save();
            }

            await recalculateRunningBalances(productId);

            return res.status(200).json({ msg: "success", result: adjItem || txn });
        } catch (err) {
            console.error("updateAdjustmentItem error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }

    async getStockAdjustmentByDocNo(req, res) {
        try {
            const { docNo } = req.body || {};
            if (!docNo) return res.status(400).json({ msg: "Bad Request", result: "docNo is required" });

            const header = await StockAdjustmentHeader.findOne({ docNo: Number(docNo) })
                .populate("createdBy", "userName role")
                .populate("locationId", "name doctorName");
            if (!header) return res.status(404).json({ msg: "Not Found", result: "Document not found" });

            let items = await StockAdjustmentItem.find({ stockAdjustmentId: header._id })
                .populate("productId", "name companyName type unit requiresExpiry sellingPrice")
                .lean();

            // Fallback to InventoryTransaction for historical documents where items were only in transactions
            if ((!items || items.length === 0) && header.docNo) {
                const txns = await InventoryTransaction.find({
                    docNo: header.docNo,
                    transactionType: "STOCK_ADJUSTMENT"
                }).populate("productId", "name companyName type unit requiresExpiry sellingPrice").lean();

                if (txns && txns.length > 0) {
                    items = txns.map(t => ({
                        _id: t._id,
                        productId: t.productId,
                        productName: t.productId?.name || "",
                        companyName: t.productId?.companyName || "",
                        type: t.productId?.type || "",
                        unit: t.productId?.unit || "",
                        requiresExpiry: t.productId?.requiresExpiry !== false,
                        expiry: t.expiry,
                        purchasePrice: (t.purchasePrice !== undefined && t.purchasePrice !== null) ? Number(t.purchasePrice) : null,
                        sellingPrice: Number(t.sellingPrice || 0),
                        price: Number(t.sellingPrice || 0),
                        quantityDelta: t.quantityDelta,
                        currentQty: t.previousBalance != null ? Number(t.previousBalance) : 0,
                        previousQuantity: t.previousBalance != null ? t.previousBalance : 0,
                        newQuantity: t.newBalance != null ? t.newBalance : 0,
                        runningBalance: t.newBalance != null ? t.newBalance : 0,
                        reason: t.remarks || "Stock Adjustment"
                    }));
                }
            }

            const doc = {
                _id: header._id,
                docNo: header.docNo,
                date: header.date,
                note: header.note,
                locationId: header.locationId,
                createdBy: header.createdBy,
                createdByRole: header.createdByRole,
                createdAt: header.createdAt,
                updatedAt: header.updatedAt,
                items: (items || []).map(item => {
                    const prod = item.productId && typeof item.productId === 'object' ? item.productId : null;
                    const resolvedSelling = (item.sellingPrice !== undefined && item.sellingPrice !== null)
                        ? Number(item.sellingPrice)
                        : Number(item.price || 0);
                    const resolvedPurchase = (item.purchasePrice !== undefined && item.purchasePrice !== null)
                        ? Number(item.purchasePrice)
                        : null;
                    const resolvedCurrentQty = item.currentQty != null
                        ? Number(item.currentQty)
                        : (item.previousQuantity != null ? Number(item.previousQuantity) : 0);
                    return {
                        _id: item._id,
                        productId: prod?._id || item.productId,
                        productName: item.productName || prod?.name || "",
                        companyName: item.companyName || prod?.companyName || "",
                        type: item.type || prod?.type || "",
                        unit: item.unit || prod?.unit || "",
                        requiresExpiry: prod ? prod.requiresExpiry !== false : true,
                        expiry: item.expiry,
                        purchasePrice: resolvedPurchase,
                        sellingPrice: resolvedSelling,
                        price: resolvedSelling,
                        quantityDelta: item.quantityDelta,
                        currentQty: resolvedCurrentQty,
                        previousQuantity: resolvedCurrentQty,
                        newQuantity: item.newQuantity != null ? item.newQuantity : Math.max(0, resolvedCurrentQty + Number(item.quantityDelta || 0)),
                        runningBalance: item.runningBalance != null ? item.runningBalance : 0,
                        reason: item.reason || item.remarks || ""
                    };
                })
            };

            return res.status(200).json({ msg: "success", result: doc });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }
}

module.exports = new stockAdjustmentController();

