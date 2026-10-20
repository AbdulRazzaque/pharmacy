const mongoose = require('mongoose');
const moment = require("moment");
const StockBalance = require("../models/StockBalanceModule");
const InventoryTransaction = require("../models/InventoryTransactionModule");
const StockOutHeader = require("../models/StockOutHeaderModule");
const StockOutItem = require("../models/StockOutItemModule");
const Product = require("../models/ProductModule");
const Location = require("../models/LocationModule");
const Sequence = require("../models/SequenceModule");
const recalculateRunningBalances = require("../utils/recalculateRunningBalances");
const {
    findMatchingStockBalance,
    normalizeExpiryDate,
    buildStockBalanceFilter,
    resolveEligibleBalances,
    buildLogicalGroupKey
} = require("../utils/stockBalanceHelper");

const peekNextStockOutDocNo = async (session = null) => {
    let query = StockOutHeader.findOne({ docNo: { $exists: true, $ne: null } }).sort({ docNo: -1 }).select('docNo');
    if (session) query = query.session(session);
    const maxHeader = await query.lean();

    let maxDocNo = 0;
    if (maxHeader && maxHeader.docNo !== undefined && maxHeader.docNo !== null) {
        const num = Number(maxHeader.docNo);
        if (Number.isFinite(num)) {
            maxDocNo = num;
        }
    }

    return maxDocNo + 1;
};
const getNextStockOutDocNo = peekNextStockOutDocNo;

const updateHeaderTotals = async (headerId, session = null) => {
    if (!headerId) return;
    const header = await StockOutHeader.findById(headerId).session(session);
    if (!header) return;
    const items = await StockOutItem.find({ stockOutHeaderId: header._id }).session(session);
    const subTotal = items.reduce((sum, i) => {
        const q = Number(i.quantity || 0);
        const p = Number(i.sellingPrice || 0);
        return sum + Math.round(q * p * 100) / 100;
    }, 0);
    const totalDiscount = items.reduce((sum, i) => {
        const q = Number(i.quantity || 0);
        const p = Number(i.sellingPrice || 0);
        const gross = Math.round(q * p * 100) / 100;
        const dPct = Number(i.discountPercentage || 0);
        const dAmt = (i.discountAmount !== undefined && i.discountAmount !== null && dPct === 0)
            ? Number(i.discountAmount)
            : Math.round(gross * dPct / 100 * 100) / 100;
        return sum + dAmt;
    }, 0);
    const grandTotal = Math.round((subTotal - totalDiscount) * 100) / 100;
    header.subTotal = Math.round(subTotal * 100) / 100;
    header.totalDiscount = Math.round(totalDiscount * 100) / 100;
    header.grandTotal = grandTotal;
    await header.save(session ? { session } : {});

    // Synchronize totals and items with StockOutPdf if record exists
    try {
        const StockOutPdf = require("../models/StockOutPdfModule");
        let pdfQuery = StockOutPdf.findOne({ docNo: header.docNo });
        if (session) pdfQuery = pdfQuery.session(session);
        const pdfDoc = await pdfQuery;
        if (pdfDoc) {
            pdfDoc.subTotal = header.subTotal;
            pdfDoc.totalDiscount = header.totalDiscount;
            pdfDoc.grandTotal = header.grandTotal;
            let itemsQuery = StockOutItem.find({ stockOutHeaderId: header._id }).populate("productId", "name unit");
            if (session) itemsQuery = itemsQuery.session(session);
            const populatedItems = await itemsQuery;
            pdfDoc.items = populatedItems.map(item => {
                const q = Number(item.quantity || 0);
                const p = Number(item.sellingPrice || 0);
                const itemTotal = Math.round(q * p * 100) / 100;
                const dPct = Number(item.discountPercentage || 0);
                const dAmt = (item.discountAmount !== undefined && item.discountAmount !== null && dPct === 0)
                    ? Number(item.discountAmount)
                    : Math.round(itemTotal * dPct / 100 * 100) / 100;
                const netTotal = Math.round((itemTotal - dAmt) * 100) / 100;
                return {
                    productId: item.productId?._id || item.productId,
                    productName: item.productId?.name || "Unknown",
                    unit: item.productId?.unit || "",
                    quantity: q,
                    sellingPrice: p,
                    discountPercentage: dPct,
                    discountAmount: dAmt,
                    itemTotal,
                    netTotal
                };
            });
            await pdfDoc.save(session ? { session } : {});
        }
    } catch (e) {
        console.error("Error syncing StockOutPdf in updateHeaderTotals:", e);
    }
};

const getAuthoritativeStock = async (productId, session = null) => {
    if (!productId) return { totalAvailable: 0, balances: [] };
    const pId = new mongoose.Types.ObjectId(String(productId));
    const balances = await StockBalance.find({
        productId: pId,
        quantity: { $gt: 0 }
    }).sort({ expiry: 1, createdAt: 1 }).session(session);

    const totalAvailable = balances.reduce((sum, b) => sum + (Number(b.quantity) || 0), 0);
    return {
        totalAvailable,
        balances
    };
};

const stockOutController = {

    async getStockOutDocNo(req, res) {
        try {
            const nextDocNo = await getNextStockOutDocNo();
            return res.status(200).json({ msg: "success", result: [{ docNo: nextDocNo }] });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async createStockOut(req, res) {
        const executeCreate = async (session) => {
            const body = req.body || {};

            let items = [];
            if (Array.isArray(body.items) && body.items.length > 0) {
                items = body.items.filter(i => !i.isDeleted);
            } else if (Array.isArray(body.updates) && body.updates.length > 0) {
                items = body.updates.filter(i => !i.isDeleted);
            } else if (body.productId || body.stockId) {
                items = [{
                    productId: body.productId || body.stockId,
                    quantity: body.quantity,
                    sellingPrice: body.sellingPrice,
                    discountPercentage: body.discountPercentage !== undefined ? body.discountPercentage : 0,
                    remarks: body.remarks || body.doctorName || body.trainerName || "",
                    doctorName: body.doctorName || "",
                    trainerName: body.trainerName || "",
                    expiry: body.expiry,
                    batchNumber: body.batchNumber
                }];
            }

            const location = body.location ||
                body.locationId ||
                items.find(i => i.locationId || i.location)?.locationId ||
                items.find(i => i.locationId || i.location)?.location;

            const date = body.date ? new Date(body.date) : new Date();
            const remarks = body.remarks || body.doctorName || body.trainerName || "";

            if (!location) {
                const err = new Error('Receiving location is required');
                err.statusCode = 400;
                throw err;
            }

            if (items.length === 0) {
                const err = new Error('At least one item is required to dispense');
                err.statusCode = 400;
                throw err;
            }

            // ═════════════════════════════════════════════════════════════════
            // PHASE 1: VALIDATE ALL (READ-ONLY, ZERO MUTATIONS)
            // ═════════════════════════════════════════════════════════════════

            // 1.1 Field validation for every line item
            for (let idx = 0; idx < items.length; idx++) {
                const item = items[idx];
                const targetProductId = item.productId || item.stockId;
                const rawQty = item.quantity;
                const requestedQty = Number(rawQty);

                if (
                    !targetProductId ||
                    rawQty === null ||
                    rawQty === undefined ||
                    rawQty === '' ||
                    !Number.isFinite(requestedQty) ||
                    !Number.isInteger(requestedQty) ||
                    requestedQty <= 0
                ) {
                    const err = new Error(`Item #${idx + 1}: Quantity must be a positive integer greater than zero`);
                    err.statusCode = 400;
                    throw err;
                }

                const rawDisc = item.discountPercentage !== undefined ? item.discountPercentage : (body.discountPercentage !== undefined ? body.discountPercentage : 0);
                const itemDiscPct = Number(rawDisc || 0);
                if (isNaN(itemDiscPct) || itemDiscPct < 0 || itemDiscPct > 100) {
                    const err = new Error(`Item #${idx + 1}: Invalid discount percentage (${rawDisc})`);
                    err.statusCode = 400;
                    throw err;
                }
            }

            // 1.2 Group requested quantities by product AND by logical inventory group
            const productTotalRequested = new Map();
            const groupTotalRequested = new Map();

            const getItemLogicalGroupKey = (item) => {
                const pId = String(item.productId || item.stockId || '');
                const normExp = normalizeExpiryDate(item.expiry);
                const expStr = normExp ? normExp.toISOString().slice(0, 10) : 'no-expiry';
                const locStr = item.locationId || location || '';
                return `grp_${pId}_${expStr}_${locStr}`;
            };

            for (const item of items) {
                const pId = String(item.productId || item.stockId);
                const qty = Number(item.quantity);
                productTotalRequested.set(pId, (productTotalRequested.get(pId) || 0) + qty);

                if (item.stockBalanceIds?.length > 0 || item.stockBalanceId || item.expiry) {
                    const gKey = getItemLogicalGroupKey(item);
                    groupTotalRequested.set(gKey, (groupTotalRequested.get(gKey) || 0) + qty);
                }
            }

            // 1.3 Validate product existence and available stock for all products
            const productDocMap = new Map();
            for (const [pId, totalRequested] of productTotalRequested.entries()) {
                if (!mongoose.Types.ObjectId.isValid(pId)) {
                    const err = new Error(`Invalid Product ID: ${pId}`);
                    err.statusCode = 400;
                    throw err;
                }

                const productDoc = await Product.findById(pId).session(session);
                if (!productDoc || productDoc.isDeleted) {
                    const err = new Error(`Product not found or inactive for ID: ${pId}`);
                    err.statusCode = 404;
                    throw err;
                }
                productDocMap.set(pId, productDoc);

                const { totalAvailable } = await getAuthoritativeStock(pId, session);
                if (totalAvailable < totalRequested) {
                    const err = new Error(`Insufficient stock for "${productDoc.name}". Requested: ${totalRequested}, Available: ${totalAvailable}`);
                    err.statusCode = 409;
                    err.code = 'INSUFFICIENT_STOCK';
                    err.availableQuantity = totalAvailable;
                    err.requestedQuantity = totalRequested;
                    err.productName = productDoc.name;
                    err.productId = pId;
                    throw err;
                }
            }

            // 1.4 Validate logical group stock availability (pooling all underlying lots with same expiry)
            const validatedGroupKeys = new Set();
            for (const item of items) {
                if (item.stockBalanceIds?.length > 0 || item.stockBalanceId || item.expiry) {
                    const pId = String(item.productId || item.stockId);
                    const productDoc = productDocMap.get(pId);
                    const gKey = getItemLogicalGroupKey(item);

                    if (validatedGroupKeys.has(gKey)) continue;
                    validatedGroupKeys.add(gKey);

                    const requestedForGroup = groupTotalRequested.get(gKey) || Number(item.quantity);

                    const { eligibleBalances, totalAvailable: groupAvailable } = await resolveEligibleBalances({
                        productId: pId,
                        expiry: item.expiry,
                        stockBalanceId: item.stockBalanceId,
                        stockBalanceIds: item.stockBalanceIds,
                        locationId: item.locationId || location || null,
                        session,
                        StockBalanceModel: StockBalance
                    });

                    if (groupAvailable < requestedForGroup) {
                        const normExp = normalizeExpiryDate(item.expiry);
                        const expFormatted = normExp ? moment(normExp).format('DD/MM/YYYY') : 'None';
                        const err = new Error(`Insufficient stock for "${productDoc?.name || 'Product'}" (Expiry: ${expFormatted}). Requested: ${requestedForGroup}, Available: ${groupAvailable}`);
                        err.statusCode = 409;
                        err.code = 'INSUFFICIENT_STOCK';
                        err.availableQuantity = groupAvailable;
                        err.requestedQuantity = requestedForGroup;
                        err.productName = productDoc?.name;
                        err.productId = pId;
                        err.expiry = expFormatted;
                        throw err;
                    }
                }
            }

            // ═════════════════════════════════════════════════════════════════
            // PHASE 2: WRITE DATA (ATOMIC TRANSACTION)
            // ═════════════════════════════════════════════════════════════════
            // All items and all products passed Phase 1 validation.
            // Now create header, deduct stock, create line items and transactions.

            const isAppend = body.isExistingDoc === true || body.append === true;
            let header = null;
            let parsedDocNo = null;

            if (isAppend) {
                const targetDocNo = Number(body.docNo);
                if (!targetDocNo || isNaN(targetDocNo)) {
                    const err = new Error('Valid document number is required when appending to an existing document');
                    err.statusCode = 400;
                    throw err;
                }
                header = await StockOutHeader.findOne({ docNo: targetDocNo }).session(session);
                if (!header) {
                    const err = new Error(`Stock Out document #${targetDocNo} not found`);
                    err.statusCode = 404;
                    throw err;
                }
                parsedDocNo = header.docNo;
                if (remarks && !header.remarks) {
                    header.remarks = remarks;
                    if (session) await header.save({ session });
                    else await StockOutHeader.findByIdAndUpdate(header._id, { remarks });
                }
            } else {
                // Creating a NEW Stock Out document with atomic concurrency protection
                let attempts = 0;
                const maxAttempts = 10;
                while (!header && attempts < maxAttempts) {
                    attempts++;

                    // Authoritative lookup: highest committed docNo in StockOutHeader
                    const latestHeader = await StockOutHeader.findOne({ docNo: { $exists: true, $ne: null } })
                        .sort({ docNo: -1 })
                        .select('docNo')
                        .session(session)
                        .lean();

                    let candidateDocNo = 1;
                    if (latestHeader && latestHeader.docNo !== undefined && latestHeader.docNo !== null) {
                        const num = Number(latestHeader.docNo);
                        if (Number.isFinite(num)) {
                            candidateDocNo = num + 1;
                        }
                    }

                    try {
                        const headerArr = await StockOutHeader.create(
                            [{
                                docNo: candidateDocNo,
                                location,
                                date,
                                remarks,
                                createdBy: req.user?._id || null,
                                createdByRole: req.user?.role || "user"
                            }],
                            session ? { session } : {}
                        );
                        header = headerArr[0];
                        parsedDocNo = header.docNo;
                    } catch (createErr) {
                        const isDupKey = createErr.code === 11000 ||
                            (createErr.name === 'MongoServerError' && createErr.code === 11000) ||
                            (createErr.message && createErr.message.includes('E11000 duplicate key'));

                        if (isDupKey && attempts < maxAttempts) {
                            await new Promise(r => setTimeout(r, Math.floor(Math.random() * 25) + 10));
                            continue;
                        }
                        throw createErr;
                    }
                }

                if (!header) {
                    const err = new Error('Could not allocate unique Stock Out document number after multiple attempts');
                    err.statusCode = 500;
                    throw err;
                }
            }

            await Sequence.findOneAndUpdate(
                { _id: "stockOutDocument" },
                { $set: { seq: header.docNo } },
                { upsert: true, session: session || undefined }
            );

            const issuedItems = [];
            const touchedProductIds = new Set();

            for (const item of items) {
                const pId = String(item.productId || item.stockId);
                const productDoc = productDocMap.get(pId);
                const requestedQty = Number(item.quantity);
                const rawDisc = item.discountPercentage !== undefined ? item.discountPercentage : (body.discountPercentage !== undefined ? body.discountPercentage : 0);
                const itemDiscPct = Number(rawDisc || 0);

                // Resolve eligible underlying balances for this line item (pooling same-expiry lots)
                const { eligibleBalances, totalAvailable } = await resolveEligibleBalances({
                    productId: pId,
                    expiry: item.expiry,
                    stockBalanceId: item.stockBalanceId,
                    stockBalanceIds: item.stockBalanceIds,
                    locationId: item.locationId || location || null,
                    session,
                    StockBalanceModel: StockBalance
                });

                if (totalAvailable < requestedQty) {
                    const normExp = normalizeExpiryDate(item.expiry);
                    const expDisplay = normExp ? moment(normExp).format('DD/MM/YYYY') : 'None';
                    const err = new Error(`Insufficient stock for "${productDoc.name}" (Expiry: ${expDisplay}). Requested: ${requestedQty}, Available: ${totalAvailable}`);
                    err.statusCode = 409;
                    err.code = 'INSUFFICIENT_STOCK';
                    err.availableQuantity = totalAvailable;
                    err.requestedQuantity = requestedQty;
                    err.productName = productDoc.name;
                    err.productId = pId;
                    err.expiry = expDisplay;
                    throw err;
                }

                let remaining = requestedQty;
                for (const bal of eligibleBalances) {
                    if (remaining <= 0) break;
                    const balQty = Number(bal.quantity) || 0;
                    if (balQty <= 0) continue;

                    const takeQty = Math.min(remaining, balQty);

                    // Atomic deduction with $gte TOCTOU guard
                    const updatedBal = await StockBalance.findOneAndUpdate(
                        { _id: bal._id, productId: new mongoose.Types.ObjectId(pId), quantity: { $gte: takeQty } },
                        { $inc: { quantity: -takeQty } },
                        { new: true, session }
                    );

                    if (!updatedBal) {
                        const recheck = await resolveEligibleBalances({
                            productId: pId,
                            expiry: item.expiry,
                            stockBalanceId: item.stockBalanceId,
                            stockBalanceIds: item.stockBalanceIds,
                            locationId: item.locationId || location || null,
                            session,
                            StockBalanceModel: StockBalance
                        });
                        const err = new Error(`Stock for "${productDoc.name}" batch changed concurrently. Available: ${recheck.totalAvailable}, Requested: ${remaining}`);
                        err.statusCode = 409;
                        err.code = 'INSUFFICIENT_STOCK';
                        err.availableQuantity = recheck.totalAvailable;
                        err.requestedQuantity = requestedQty;
                        err.productName = productDoc.name;
                        err.productId = pId;
                        throw err;
                    }

                    const prevQty = balQty;
                    const newQty = updatedBal.quantity;
                    const itemPrice = Number(
                        (item.sellingPrice !== undefined && item.sellingPrice !== null && item.sellingPrice !== '' && !isNaN(Number(item.sellingPrice)))
                            ? Number(item.sellingPrice)
                            : (productDoc?.sellingPrice ?? updatedBal.sellingPrice ?? 0)
                    );
                    const itemTotal = Math.round((takeQty * itemPrice) * 100) / 100;
                    const discountAmount = Math.round((itemTotal * itemDiscPct / 100) * 100) / 100;
                    const netTotal = Math.round((itemTotal - discountAmount) * 100) / 100;

                    const outItemArr = await StockOutItem.create(
                        [{
                            stockOutHeaderId: header._id,
                            productId: pId,
                            stockBalanceId: updatedBal._id,
                            quantity: takeQty,
                            sellingPrice: itemPrice,
                            purchasingPrice: updatedBal.purchasingPrice || 0,
                            expiry: updatedBal.expiry,
                            batchNumber: updatedBal.batchNumber || "",
                            remarks: item.remarks || remarks || "",
                            discountPercentage: itemDiscPct,
                            discountAmount,
                            itemTotal,
                            netTotal
                        }],
                        session ? { session } : {}
                    );
                    const outItem = outItemArr[0];

                    const txn = new InventoryTransaction({
                        productId: pId,
                        stockBalanceId: updatedBal._id,
                        locationId: location,
                        batchNumber: updatedBal.batchNumber || "",
                        expiry: updatedBal.expiry,
                        quantityDelta: -takeQty,
                        previousBalance: prevQty,
                        newBalance: newQty,
                        unitCost: updatedBal.purchasingPrice || 0,
                        sellingPrice: itemPrice,
                        transactionType: "STOCK_OUT",
                        referenceType: "StockOut",
                        referenceId: outItem._id,
                        docNo: parsedDocNo,
                        createdBy: req.user?._id,
                        date,
                        remarks: item.remarks || remarks || "Stock Out"
                    });
                    await txn.save(session ? { session } : {});

                    issuedItems.push(outItem);
                    remaining -= takeQty;
                }

                if (remaining > 0) {
                    const recheck = await getAuthoritativeStock(pId, session);
                    const err = new Error(`Insufficient stock remaining for "${productDoc.name}". Available: ${recheck.totalAvailable}, Requested: ${remaining}`);
                    err.statusCode = 409;
                    err.code = 'INSUFFICIENT_STOCK';
                    err.availableQuantity = recheck.totalAvailable;
                    err.requestedQuantity = requestedQty;
                    err.productName = productDoc.name;
                    throw err;
                }

                touchedProductIds.add(pId);
            }

            // Recalculate running balances for all touched products
            for (const pId of touchedProductIds) {
                await recalculateRunningBalances(pId, session);
            }

            await updateHeaderTotals(header._id, session);
            const updatedHeader = await StockOutHeader.findById(header._id).session(session).lean();

            return { header: updatedHeader, items: issuedItems };
        };

        const handleError = (err, res) => {
            console.error('createStockOut error:', err);
            if (err.code === 'INSUFFICIENT_STOCK') {
                return res.status(409).json({
                    msg: 'error',
                    code: 'INSUFFICIENT_STOCK',
                    error: err.message,
                    availableQuantity: err.availableQuantity,
                    requestedQuantity: err.requestedQuantity,
                    productName: err.productName
                });
            }
            if (err.statusCode === 400) {
                return res.status(400).json({ msg: 'error', error: err.message });
            }
            if (err.statusCode === 404) {
                return res.status(404).json({ msg: 'error', error: err.message });
            }
            return res.status(500).json({ msg: 'error', error: err.message });
        };

        const runTransactionWithRetry = async () => {
            let txAttempts = 0;
            const maxTxAttempts = 5;

            while (txAttempts < maxTxAttempts) {
                txAttempts++;
                const session = await mongoose.startSession();
                let useTransaction = true;
                try {
                    session.startTransaction();
                } catch (e) {
                    useTransaction = false;
                    session.endSession();
                }

                if (!useTransaction) {
                    return await executeCreate(null);
                }

                try {
                    const result = await executeCreate(session);
                    await session.commitTransaction();
                    session.endSession();
                    return result;
                } catch (txError) {
                    try {
                        await session.abortTransaction();
                    } catch (abortErr) {
                        // ignore abort error
                    }
                    session.endSession();

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        return await executeCreate(null);
                    }

                    const isDupKey = txError.code === 11000 ||
                        (txError.name === 'MongoServerError' && txError.code === 11000) ||
                        errorMsg.includes('E11000 duplicate key');
                    const isWriteConflict = txError.code === 112 ||
                        txError.codeName === 'WriteConflict' ||
                        errorMsg.includes('WriteConflict');
                    const isTransient = txError.hasErrorLabel && txError.hasErrorLabel('TransientTransactionError');

                    if ((isDupKey || isWriteConflict || isTransient) && txAttempts < maxTxAttempts) {
                        await new Promise(r => setTimeout(r, Math.floor(Math.random() * 30) + 15));
                        continue;
                    }

                    throw txError;
                }
            }
        };

        try {
            const result = await runTransactionWithRetry();
            return res.status(200).json({ msg: 'success', result: { ...result.header, items: result.items } });
        } catch (err) {
            return handleError(err, res);
        }
    },

    async stockOuts(req, res) {
        return stockOutController.createStockOut(req, res);
    },

    async stockOutAgainByDocNo(req, res) {
        req.body = { ...req.body, isExistingDoc: true };
        return stockOutController.createStockOut(req, res);
    },

    async getStockOutDocs(req, res) {
        try {
            const headers = await StockOutHeader.find({})
                .populate("location", "name doctorName trainerName")
                .populate("createdBy", "userName")
                .sort({ docNo: -1 })
                .lean();

            const docs = await Promise.all(headers.map(async (h) => {
                const items = await StockOutItem.find({ stockOutHeaderId: h._id }).lean();
                const totalQuantity = items.reduce((sum, i) => sum + (i.quantity || 0), 0);
                const subTotal = items.reduce((sum, i) => sum + (i.itemTotal !== undefined && i.itemTotal !== null ? Number(i.itemTotal) : ((i.quantity || 0) * (i.sellingPrice || 0))), 0);
                const totalDiscount = items.reduce((sum, i) => sum + (Number(i.discountAmount) || 0), 0);
                const grandTotal = items.reduce((sum, i) => sum + (i.netTotal !== undefined && i.netTotal !== null ? Number(i.netTotal) : ((i.quantity || 0) * (i.sellingPrice || 0) - (Number(i.discountAmount) || 0))), 0);
                const uniqueProducts = new Set(items.map(i => String(i.productId)));
                return {
                    _id: h._id,
                    docNo: h.docNo,
                    location: h.location,
                    date: h.date || h.createdAt,
                    createdAt: h.createdAt,
                    createdBy: h.createdBy ? { _id: h.createdBy._id, userName: h.createdBy.userName } : null,
                    totalProducts: Array.from(uniqueProducts).length,
                    totalQuantity,
                    subTotal: Math.round(subTotal * 100) / 100,
                    totalDiscount: Math.round(totalDiscount * 100) / 100,
                    grandTotal: Math.round(grandTotal * 100) / 100,
                    items
                };
            }));

            return res.status(200).json({ msg: "success", result: docs });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getTrainerExpense(req, res) {
        try {
            const StockOutPdf = require("../models/StockOutPdfModule");
            const moment = require("moment");

            const trainerQuery = req.query.trainer || req.query.trainerName || req.body?.trainer || req.body?.trainerName || "";
            const trainerId = req.query.trainerId || req.body?.trainerId || "";
            const locationQuery = req.query.locationId || req.query.location || req.body?.locationId || req.body?.location || "";
            const targetTrainer = trainerQuery.trim();
            const targetLocation = locationQuery.trim();

            // Resolve reference date (defaults to current date in server local time)
            const dateParam = req.query.date || req.query.today || req.body?.date || req.body?.today;
            const monthParam = req.query.month || req.body?.month;
            const yearParam = req.query.year || req.body?.year;

            let refDate = (dateParam && moment(dateParam).isValid()) ? moment(dateParam) : moment();

            let monthStr = refDate.format("YYYY-MM");
            let fromDateStr = refDate.clone().startOf("month").format("YYYY-MM-DD");
            let toDateStr = refDate.format("YYYY-MM-DD");

            if (yearParam && monthParam) {
                const y = Number(yearParam);
                const m = Number(monthParam);
                if (!isNaN(y) && !isNaN(m) && m >= 1 && m <= 12) {
                    const mDate = moment(`${y}-${String(m).padStart(2, '0')}-01`, 'YYYY-MM-DD');
                    if (mDate.isValid()) {
                        refDate = mDate;
                        monthStr = mDate.format("YYYY-MM");
                        fromDateStr = mDate.clone().startOf("month").format("YYYY-MM-DD");
                        toDateStr = mDate.clone().endOf("month").format("YYYY-MM-DD");
                    }
                }
            }

            if (req.query.toDate || req.query.endDate || req.body?.toDate || req.body?.endDate) {
                const customTo = req.query.toDate || req.query.endDate || req.body?.toDate || req.body?.endDate;
                if (moment(customTo).isValid()) {
                    toDateStr = moment(customTo).format("YYYY-MM-DD");
                }
            }

            if (req.query.fromDate || req.query.startDate || req.body?.fromDate || req.body?.startDate) {
                const customFrom = req.query.fromDate || req.query.startDate || req.body?.fromDate || req.body?.startDate;
                if (moment(customFrom).isValid()) {
                    fromDateStr = moment(customFrom).format("YYYY-MM-DD");
                }
            }

            if (!targetTrainer && !trainerId && !targetLocation) {
                return res.status(200).json({
                    msg: "success",
                    trainerName: "",
                    month: monthStr,
                    fromDate: fromDateStr,
                    toDate: toDateStr,
                    totalExpense: 0,
                    documentsCount: 0,
                    documents: []
                });
            }

            const normTarget = targetTrainer.toLowerCase().replace(/[.\-_,]/g, ' ').replace(/\s+/g, ' ').trim();

            // Broad date filter to cover buffer around current range
            const queryStart = moment(fromDateStr).clone().subtract(2, "days").startOf("day").toDate();
            const queryEnd = moment(toDateStr).clone().add(2, "days").endOf("day").toDate();

            const headerFilter = {
                date: { $gte: queryStart, $lte: queryEnd }
            };

            if (targetLocation && mongoose.Types.ObjectId.isValid(targetLocation)) {
                headerFilter.location = new mongoose.Types.ObjectId(targetLocation);
            }

            const headers = await StockOutHeader.find(headerFilter)
                .populate("location", "name doctorName trainerName")
                .sort({ docNo: 1 })
                .lean();

            const docNos = headers.map(h => Number(h.docNo)).filter(Boolean);
            const pdfRecords = docNos.length > 0
                ? await StockOutPdf.find({ docNo: { $in: docNos } }).lean()
                : [];
            const pdfMap = new Map();
            pdfRecords.forEach(pdf => {
                if (pdf.docNo) pdfMap.set(Number(pdf.docNo), pdf);
            });

            let totalExpense = 0;
            const matchingDocs = [];

            for (const h of headers) {
                const pdf = pdfMap.get(Number(h.docNo));
                const docTrainer = (pdf?.trainerName || h.location?.trainerName || "").trim();
                const normDocTrainer = docTrainer.toLowerCase().replace(/[.\-_,]/g, ' ').replace(/\s+/g, ' ').trim();

                // Check trainer match
                if (normTarget) {
                    if (!normDocTrainer) {
                        // Document has no trainer: NEVER match a specific trainer query
                        continue;
                    }
                    let isTrainerMatch = false;
                    if (normDocTrainer === normTarget) {
                        isTrainerMatch = true;
                    } else if (normDocTrainer.length >= 3 && normTarget.includes(normDocTrainer)) {
                        isTrainerMatch = true;
                    } else if (normTarget.length >= 3 && normDocTrainer.includes(normTarget)) {
                        isTrainerMatch = true;
                    }

                    if (!isTrainerMatch) {
                        continue;
                    }
                } else if (trainerId) {
                    if (String(h.location?._id || '') !== String(trainerId)) {
                        continue;
                    }
                }

                // Location match (if specified)
                if (targetLocation) {
                    const docLocId = String(h.location?._id || h.location || '');
                    const docLocName = (h.location?.name || pdf?.locationName || '').toLowerCase().trim();
                    const targetLocNorm = targetLocation.toLowerCase().trim();

                    const matchesLocId = docLocId && docLocId === targetLocation;
                    const matchesLocName = docLocName && (docLocName === targetLocNorm || docLocName.includes(targetLocNorm));

                    if (!matchesLocId && !matchesLocName) {
                        continue;
                    }
                }

                // Check transaction date belongs to range
                const docDateStr = moment(h.date || h.createdAt).format("YYYY-MM-DD");
                if (docDateStr < fromDateStr || docDateStr > toDateStr) {
                    continue;
                }

                let docNetTotal = Number(h.grandTotal ?? 0);
                if (isNaN(docNetTotal) || (h.totalDiscount > 0 && h.grandTotal === h.subTotal && h.subTotal > 0)) {
                    docNetTotal = Math.round(((h.subTotal || 0) - (h.totalDiscount || 0)) * 100) / 100;
                }
                totalExpense += docNetTotal;
                matchingDocs.push({
                    docNo: h.docNo,
                    date: docDateStr,
                    grandTotal: docNetTotal,
                    trainerName: docTrainer || targetTrainer,
                    locationName: h.location?.name || pdf?.locationName || ""
                });
            }

            const roundedTotal = Math.round(totalExpense * 100) / 100;

            return res.status(200).json({
                msg: "success",
                trainerName: targetTrainer,
                month: monthStr,
                fromDate: fromDateStr,
                toDate: toDateStr,
                totalExpense: roundedTotal,
                documentsCount: matchingDocs.length,
                documents: matchingDocs
            });
        } catch (err) {
            console.error("getTrainerExpense error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getStockOutByDocNo(req, res) {
        try {
            const { docNo } = req.body || {};
            if (!docNo) return res.status(400).send("docNo required");

            const header = await StockOutHeader.findOne({ docNo: Number(docNo) })
                .populate("location", "name doctorName trainerName")
                .populate("createdBy", "userName role");

            if (!header) return res.status(404).send("Document not found");

            const items = await StockOutItem.find({ stockOutHeaderId: header._id })
                .populate("productId", "name companyName type unit");

            const locationObj = header.location;
            const locationId = locationObj?._id || locationObj || null;
            const locationName = locationObj?.name || "";
            const doctorName = locationObj?.doctorName || "";
            const trainerName = locationObj?.trainerName || "";

            const subTotal = items.reduce((sum, item) => {
                const q = Number(item.quantity || 0);
                const p = Number(item.sellingPrice || 0);
                return sum + Math.round(q * p * 100) / 100;
            }, 0);
            const totalDiscount = items.reduce((sum, item) => {
                const q = Number(item.quantity || 0);
                const p = Number(item.sellingPrice || 0);
                const gross = Math.round(q * p * 100) / 100;
                const dPct = Number(item.discountPercentage || 0);
                const dAmt = (item.discountAmount !== undefined && item.discountAmount !== null && dPct === 0)
                    ? Number(item.discountAmount)
                    : Math.round(gross * dPct / 100 * 100) / 100;
                return sum + dAmt;
            }, 0);
            const grandTotal = Math.round((subTotal - totalDiscount) * 100) / 100;

            const formatted = [{
                _id: { docNo: header.docNo },
                docNo: header.docNo,
                date: header.date || header.createdAt,
                createdAt: header.createdAt,
                headerId: header._id,
                location: locationObj,
                locationId: locationId,
                locationName: locationName,
                doctorName: doctorName,
                trainerName: trainerName,
                subTotal: Math.round(subTotal * 100) / 100,
                totalDiscount: Math.round(totalDiscount * 100) / 100,
                grandTotal: Math.round(grandTotal * 100) / 100,
                doc: items.map(item => {
                    const q = Number(item.quantity || 0);
                    const p = Number(item.sellingPrice || 0);
                    const gross = Math.round(q * p * 100) / 100;
                    const dPct = Number(item.discountPercentage || 0);
                    const dAmt = (item.discountAmount !== undefined && item.discountAmount !== null && dPct === 0)
                        ? Number(item.discountAmount)
                        : Math.round(gross * dPct / 100 * 100) / 100;
                    const nTotal = Math.round((gross - dAmt) * 100) / 100;
                    return {
                        _id: item._id,
                        docNo: header.docNo,
                        name: item.productId?.name || "",
                        companyName: item.productId?.companyName || item.companyName || "",
                        location: locationObj,
                        locationId: locationId,
                        locationName: locationName,
                        doctorName: doctorName,
                        trainerName: trainerName,
                        productId: item.productId?._id || item.productId,
                        product: item.productId,
                        quantity: item.quantity,
                        unit: item.productId?.unit || "",
                        sellingPrice: p,
                        purchasingPrice: item.purchasingPrice,
                        discountPercentage: dPct,
                        discountAmount: dAmt,
                        itemTotal: gross,
                        netTotal: nTotal,
                        prevQuantity: 0,
                        expiry: item.expiry,
                        batchNumber: item.batchNumber || "",
                        stockBalanceId: item.stockBalanceId?._id || item.stockBalanceId || null,
                        date: header.date || item.createdAt,
                        createdAt: item.createdAt,
                        remarks: item.remarks
                    };
                })
            }];

            return res.status(200).json({ msg: "success", result: formatted });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getDocumentStockOut(req, res) {
        return stockOutController.getStockOutByDocNo(req, res);
    },

    async getSummaryStockOut(req, res) {
        return res.status(200).json({ msg: "success", result: [] });
    },

    async getStockAllStockOut(req, res) {
        return res.status(200).json({ msg: "success", result: [] });
    },

    async stockOutUpdateQuantity(req, res) {
        try {
            const id = req.params.itemId || req.params.id || req.body._id || req.body.itemId;
            const { quantity, sellingPrice, discountPercentage, locationId, location, doctorName, trainerName } = req.body || {};

            const item = await StockOutItem.findById(id);
            if (!item) return res.status(404).json({ msg: "error", result: "Stock Out item not found" });

            if (discountPercentage !== undefined && discountPercentage !== null) {
                let discPct = Number(discountPercentage);
                if (isNaN(discPct) || discPct < 0 || discPct > 100) {
                    return res.status(400).json({ msg: "error", result: "Discount percentage must be between 0 and 100" });
                }
                item.discountPercentage = discPct;
            }

            const oldQty = Number(item.quantity || 0);
            const newQty = quantity !== undefined ? Number(quantity) : oldQty;
            const diff = newQty - oldQty;

            const productId = item.productId;

            // Update Header location if changed
            const targetLocation = locationId || location;
            if (targetLocation) {
                await StockOutHeader.findByIdAndUpdate(item.stockOutHeaderId, {
                    location: targetLocation
                });
            }

            // Check stock availability if increasing Stock Out quantity
            if (diff > 0) {
                const { eligibleBalances, totalAvailable } = await resolveEligibleBalances({
                    productId,
                    expiry: item.expiry,
                    stockBalanceId: item.stockBalanceId,
                    locationId: item.locationId || targetLocation || null,
                    StockBalanceModel: StockBalance
                });
                if (totalAvailable < diff) {
                    return res.status(400).json({
                        msg: "error",
                        result: `Insufficient stock to increase Stock Out. Needed: ${diff}, Available: ${totalAvailable}`
                    });
                }
                let remaining = diff;
                for (const bal of eligibleBalances) {
                    if (remaining <= 0) break;
                    const balQty = Number(bal.quantity) || 0;
                    if (balQty <= 0) continue;
                    const takeQty = Math.min(remaining, balQty);
                    const updatedBal = await StockBalance.findOneAndUpdate(
                        { _id: bal._id, productId: new mongoose.Types.ObjectId(String(productId)), quantity: { $gte: takeQty } },
                        { $inc: { quantity: -takeQty } },
                        { new: true }
                    );
                    if (!updatedBal) {
                        return res.status(400).json({
                            msg: "error",
                            result: `Stock balance changed concurrently. Please try again.`
                        });
                    }
                    remaining -= takeQty;
                }
            } else if (diff < 0) {
                // Return stock
                const returnQty = Math.abs(diff);
                let bal = null;
                if (item.stockBalanceId) {
                    bal = await StockBalance.findById(item.stockBalanceId);
                }
                if (!bal && item.expiry) {
                    bal = await findMatchingStockBalance(item.productId, item.expiry, item.batchNumber, targetLocation);
                }
                if (!bal) {
                    bal = await StockBalance.findOne({ productId: item.productId }).sort({ createdAt: -1 });
                }
                if (bal) {
                    await StockBalance.findByIdAndUpdate(bal._id, { $inc: { quantity: returnQty } });
                } else {
                    await StockBalance.create({
                        productId: item.productId,
                        locationId: targetLocation || null,
                        expiry: normalizeExpiryDate(item.expiry),
                        batchNumber: item.batchNumber || "",
                        quantity: returnQty,
                        purchasingPrice: item.purchasingPrice || 0,
                        sellingPrice: item.sellingPrice || 0
                    });
                }
            }

            item.quantity = newQty;
            if (sellingPrice !== undefined && sellingPrice !== null) {
                item.sellingPrice = Number(sellingPrice);
            }
            if (remarks !== undefined || doctorName !== undefined || trainerName !== undefined) {
                item.remarks = remarks || doctorName || trainerName || item.remarks;
            }
            const itemPrice = Number(item.sellingPrice || 0);
            const itemTotal = Math.round((newQty * itemPrice) * 100) / 100;
            const discountAmount = Math.round((itemTotal * (item.discountPercentage || 0) / 100) * 100) / 100;
            const netTotal = Math.round((itemTotal - discountAmount) * 100) / 100;

            item.itemTotal = itemTotal;
            item.discountAmount = discountAmount;
            item.netTotal = netTotal;
            await item.save();

            // Update InventoryTransaction
            await InventoryTransaction.updateMany(
                { referenceId: item._id },
                {
                    $set: {
                        quantityDelta: -newQty,
                        sellingPrice: item.sellingPrice,
                        locationId: targetLocation || undefined
                    }
                }
            );

            // Reconcile product balances
            await recalculateRunningBalances(productId);
            await updateHeaderTotals(item.stockOutHeaderId);

            return res.status(200).json({ msg: "success", result: item });
        } catch (err) {
            console.error("stockOutUpdateQuantity error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async bulkUpdate(req, res) {
        const executeUpdate = async (session) => {
            const { updates, docNo, location, locationId } = req.body || {};
            if (!Array.isArray(updates)) {
                throw new Error("updates must be an array");
            }

            const parsedDocNo = Number(docNo || updates[0]?.docNo || 1);
            let header = await StockOutHeader.findOne({ docNo: parsedDocNo }).session(session);

            const docLocation = location ||
                locationId ||
                header?.location ||
                updates.find(u => u.locationId || u.location)?.locationId ||
                updates.find(u => u.locationId || u.location)?.location;

            let locationDoc = null;
            if (docLocation) {
                if (!mongoose.Types.ObjectId.isValid(docLocation)) {
                    throw new Error("Invalid location identifier: " + docLocation);
                }
                let locQuery = Location.findById(docLocation);
                if (session) locQuery = locQuery.session(session);
                locationDoc = await locQuery;
                if (!locationDoc) {
                    throw new Error("Selected location not found");
                }
            }

            const inputDate = req.body?.documentDate || req.body?.date;
            let headerDateChanged = false;
            if (inputDate) {
                const parsedDate = new Date(inputDate);
                if (!isNaN(parsedDate.getTime())) {
                    header.date = parsedDate;
                    headerDateChanged = true;
                }
            }

            if (!header) {
                const headerArr = await StockOutHeader.create(
                    [{
                        docNo: parsedDocNo,
                        location: locationDoc ? locationDoc._id : null,
                        date: inputDate && !isNaN(new Date(inputDate).getTime()) ? new Date(inputDate) : new Date(),
                        createdBy: req.user?._id || null,
                        createdByRole: req.user?.role || "user"
                    }],
                    session ? { session } : {}
                );
                header = headerArr[0];
                await Sequence.findOneAndUpdate(
                    { _id: "stockOutDocument" },
                    { $max: { seq: parsedDocNo } },
                    { upsert: true, session }
                );
            } else {
                let headerModified = false;
                if (locationDoc && String(header.location) !== String(locationDoc._id)) {
                    header.location = locationDoc._id;
                    headerModified = true;
                }
                if (headerDateChanged) {
                    headerModified = true;
                }
                if (headerModified) {
                    await header.save(session ? { session } : {});
                }
            }

            if (headerDateChanged && header?.date) {
                await InventoryTransaction.updateMany(
                    { docNo: header.docNo },
                    { $set: { date: header.date } },
                    session ? { session } : {}
                );
            }

            if (locationDoc) {
                await InventoryTransaction.updateMany(
                    { docNo: header.docNo },
                    { $set: { locationId: locationDoc._id } },
                    session ? { session } : {}
                );
            }

            try {
                const StockOutPdf = require("../models/StockOutPdfModule");
                const pdfUpdate = {};
                if (headerDateChanged && header?.date) {
                    pdfUpdate.date = header.date;
                }
                if (locationDoc) {
                    pdfUpdate.locationId = locationDoc._id;
                    pdfUpdate.locationName = locationDoc.name;
                    if (locationDoc.trainerName) pdfUpdate.trainerName = locationDoc.trainerName;
                    if (locationDoc.doctorName) pdfUpdate.veterinarian = locationDoc.doctorName;
                }
                if (Object.keys(pdfUpdate).length > 0) {
                    await StockOutPdf.updateMany(
                        { docNo: header.docNo },
                        { $set: pdfUpdate }
                    );
                }
            } catch (e) {
                console.error("Error updating StockOutPdf in bulkUpdate:", e);
            }

            const touchedProductIds = new Set();

            for (const update of updates) {
                const { _id, productId, quantity, sellingPrice, isDeleted, remarks, stockId } = update;
                const targetProductId = productId || stockId;

                // 1. New item added in doc
                if (!_id || String(_id).startsWith("new_")) {
                    if (isDeleted) continue;
                    if (!targetProductId) continue;

                    const requestedQty = Number(quantity || 0);
                    if (requestedQty <= 0) continue;

                    const pId = String(targetProductId);
                    const productDoc = await Product.findById(pId).session(session);
                    if (!productDoc) {
                        throw new Error(`Product not found for ID: ${pId}`);
                    }

                    const itemLoc = update.locationId || update.location || (locationDoc && locationDoc._id) || header.location || null;

                    // Resolve eligible underlying balances for this item (pooling same-expiry lots)
                    const { eligibleBalances, totalAvailable } = await resolveEligibleBalances({
                        productId: pId,
                        expiry: update.expiry,
                        stockBalanceId: update.stockBalanceId,
                        stockBalanceIds: update.stockBalanceIds,
                        locationId: itemLoc,
                        session,
                        StockBalanceModel: StockBalance
                    });

                    if (totalAvailable < requestedQty) {
                        const normExp = normalizeExpiryDate(update.expiry);
                        const expFormatted = normExp ? moment(normExp).format('DD/MM/YYYY') : 'None';
                        throw new Error(`Insufficient stock for "${productDoc.name}" (Expiry: ${expFormatted}). Requested: ${requestedQty}, Available: ${totalAvailable}`);
                    }

                    let remaining = requestedQty;
                    for (const bal of eligibleBalances) {
                        if (remaining <= 0) break;
                        const balQty = Number(bal.quantity) || 0;
                        if (balQty <= 0) continue;

                        const takeQty = Math.min(remaining, balQty);
                        const updatedBal = await StockBalance.findOneAndUpdate(
                            { _id: bal._id, productId: new mongoose.Types.ObjectId(String(pId)), quantity: { $gte: takeQty } },
                            { $inc: { quantity: -takeQty } },
                            { new: true, session }
                        );

                        if (!updatedBal) {
                            throw new Error(`Insufficient stock for "${productDoc.name}". Stock was modified concurrently.`);
                        }

                        const prevQty = updatedBal.quantity + takeQty;
                        const itemDiscPct = Number(update.discountPercentage || 0);
                        if (isNaN(itemDiscPct) || itemDiscPct < 0 || itemDiscPct > 100) {
                            throw new Error(`Invalid discount percentage (${update.discountPercentage})`);
                        }
                        const itemPrice = Number(sellingPrice ?? bal.sellingPrice ?? 0);
                        const itemTotal = Math.round((takeQty * itemPrice) * 100) / 100;
                        const discountAmount = Math.round((itemTotal * itemDiscPct / 100) * 100) / 100;
                        const netTotal = Math.round((itemTotal - discountAmount) * 100) / 100;

                        const outItemArr = await StockOutItem.create(
                            [{
                                stockOutHeaderId: header._id,
                                productId: pId,
                                stockBalanceId: updatedBal._id,
                                quantity: takeQty,
                                sellingPrice: itemPrice,
                                purchasingPrice: updatedBal.purchasingPrice || 0,
                                expiry: updatedBal.expiry,
                                batchNumber: updatedBal.batchNumber || "",
                                remarks: remarks || "Stock Out added via bulk update",
                                discountPercentage: itemDiscPct,
                                discountAmount,
                                itemTotal,
                                netTotal
                            }],
                            session ? { session } : {}
                        );
                        const outItem = outItemArr[0];

                        const txn = new InventoryTransaction({
                            productId: pId,
                            stockBalanceId: updatedBal._id,
                            locationId: itemLoc,
                            batchNumber: updatedBal.batchNumber || "",
                            expiry: updatedBal.expiry,
                            quantityDelta: -takeQty,
                            previousBalance: prevQty,
                            newBalance: updatedBal.quantity,
                            unitCost: updatedBal.purchasingPrice || 0,
                            sellingPrice: Number(sellingPrice ?? updatedBal.sellingPrice ?? 0),
                            transactionType: "STOCK_OUT",
                            referenceType: "StockOut",
                            referenceId: outItem._id,
                            docNo: parsedDocNo,
                            createdBy: req.user?._id,
                            date: header.date || new Date(),
                            remarks: remarks || "Stock Out added via bulk update"
                        });
                        await txn.save(session ? { session } : {});

                        remaining -= takeQty;
                    }
                    touchedProductIds.add(pId);
                }
                // 2. Existing item
                else {
                    const item = await StockOutItem.findById(_id).session(session);
                    if (!item) continue;

                    const oldProductId = String(item.productId?._id || item.productId);
                    const newProductId = String(targetProductId || oldProductId);
                    const oldQty = Number(item.quantity || 0);
                    const newQty = quantity !== undefined ? Number(quantity) : oldQty;
                    const oldExpiry = item.expiry ? new Date(item.expiry) : null;
                    const newExpiry = update.expiry ? new Date(update.expiry) : null;

                    const productChanged = oldProductId !== newProductId;
                    const expiryChanged = (oldExpiry ? oldExpiry.getTime() : null) !== (newExpiry ? newExpiry.getTime() : null);

                    // 2a. Delete item
                    if (isDeleted) {
                        let bal = null;
                        if (item.stockBalanceId) {
                            bal = await StockBalance.findById(item.stockBalanceId).session(session);
                        }
                        if (!bal && oldExpiry) {
                            bal = await findMatchingStockBalance(oldProductId, oldExpiry, item.batchNumber, item.locationId, session);
                        }
                        if (!bal) {
                            bal = await StockBalance.findOne({ productId: oldProductId }).sort({ createdAt: -1 }).session(session);
                        }

                        if (bal) {
                            await StockBalance.findByIdAndUpdate(bal._id, { $inc: { quantity: oldQty } }, { session });
                        } else {
                            await StockBalance.create(
                                [{
                                    productId: oldProductId,
                                    expiry: normalizeExpiryDate(oldExpiry),
                                    batchNumber: item.batchNumber || null,
                                    quantity: oldQty,
                                    purchasingPrice: item.purchasingPrice || 0,
                                    sellingPrice: item.sellingPrice || 0,
                                    locationId: item.locationId || null
                                }],
                                session ? { session } : {}
                            );
                        }

                        await InventoryTransaction.deleteMany(
                            { referenceId: item._id },
                            session ? { session } : {}
                        );

                        await StockOutItem.findByIdAndDelete(_id, session ? { session } : {});
                        touchedProductIds.add(oldProductId);
                    }
                    // 2b. Product Changed
                    else if (productChanged) {
                        // Return old product quantity to old product stock balance
                        let oldBal = null;
                        if (item.stockBalanceId) {
                            oldBal = await StockBalance.findById(item.stockBalanceId).session(session);
                        }
                        if (!oldBal && oldExpiry) {
                            oldBal = await findMatchingStockBalance(oldProductId, oldExpiry, item.batchNumber, item.locationId, session);
                        }
                        if (!oldBal) {
                            oldBal = await StockBalance.findOne({ productId: oldProductId }).sort({ createdAt: -1 }).session(session);
                        }
                        if (oldBal) {
                            await StockBalance.findByIdAndUpdate(oldBal._id, { $inc: { quantity: oldQty } }, { session });
                        } else {
                            await StockBalance.create(
                                [{
                                    productId: oldProductId,
                                    expiry: normalizeExpiryDate(oldExpiry),
                                    batchNumber: item.batchNumber || null,
                                    quantity: oldQty,
                                    purchasingPrice: item.purchasingPrice || 0,
                                    sellingPrice: item.sellingPrice || 0,
                                    locationId: item.locationId || null
                                }],
                                session ? { session } : {}
                            );
                        }
                        touchedProductIds.add(oldProductId);

                        // Deduct new product quantity from new product stock balance
                        const productDoc = await Product.findById(newProductId).session(session);
                        if (!productDoc) {
                            throw new Error(`Product not found for ID: ${newProductId}`);
                        }

                        const itemLoc = update.locationId || update.location || (locationDoc && locationDoc._id) || header.location || null;
                        const { eligibleBalances, totalAvailable } = await resolveEligibleBalances({
                            productId: newProductId,
                            expiry: update.expiry,
                            stockBalanceId: update.stockBalanceId,
                            stockBalanceIds: update.stockBalanceIds,
                            locationId: itemLoc,
                            session,
                            StockBalanceModel: StockBalance
                        });

                        if (totalAvailable < newQty) {
                            const normExp = normalizeExpiryDate(update.expiry);
                            const expFormatted = normExp ? moment(normExp).format('DD/MM/YYYY') : 'None';
                            throw new Error(`Insufficient stock for "${productDoc.name}" (Expiry: ${expFormatted}). Requested: ${newQty}, Available: ${totalAvailable}`);
                        }

                        let remaining = newQty;
                        let lastUpdatedBal = null;
                        for (const b of eligibleBalances) {
                            if (remaining <= 0) break;
                            const balQty = Number(b.quantity) || 0;
                            if (balQty <= 0) continue;
                            const takeQty = Math.min(remaining, balQty);
                            const updatedBal = await StockBalance.findOneAndUpdate(
                                { _id: b._id, productId: new mongoose.Types.ObjectId(String(newProductId)), quantity: { $gte: takeQty } },
                                { $inc: { quantity: -takeQty } },
                                { new: true, session }
                            );
                            if (!updatedBal) {
                                throw new Error(`Stock for "${productDoc.name}" changed concurrently.`);
                            }
                            lastUpdatedBal = updatedBal;
                            remaining -= takeQty;
                        }

                        const itemDiscPct = Number(update.discountPercentage !== undefined ? update.discountPercentage : (item.discountPercentage || 0));
                        if (isNaN(itemDiscPct) || itemDiscPct < 0 || itemDiscPct > 100) {
                            throw new Error("Discount percentage must be between 0 and 100");
                        }
                        const itemPrice = Number(sellingPrice ?? lastUpdatedBal?.sellingPrice ?? productDoc.sellingPrice ?? item.sellingPrice ?? 0);
                        const itemTotal = Math.round((newQty * itemPrice) * 100) / 100;
                        const discountAmount = Math.round((itemTotal * itemDiscPct / 100) * 100) / 100;
                        const netTotal = Math.round((itemTotal - discountAmount) * 100) / 100;

                        item.productId = newProductId;
                        item.stockBalanceId = lastUpdatedBal?._id || item.stockBalanceId;
                        item.quantity = newQty;
                        item.sellingPrice = itemPrice;
                        item.purchasingPrice = lastUpdatedBal?.purchasingPrice || 0;
                        item.expiry = lastUpdatedBal?.expiry || update.expiry;
                        item.batchNumber = lastUpdatedBal?.batchNumber || update.batchNumber || "";
                        item.discountPercentage = itemDiscPct;
                        item.discountAmount = discountAmount;
                        item.itemTotal = itemTotal;
                        item.netTotal = netTotal;
                        if (remarks !== undefined) {
                            item.remarks = remarks;
                        }
                        await item.save(session ? { session } : {});

                        await InventoryTransaction.updateMany(
                            { referenceId: item._id },
                            {
                                $set: {
                                    productId: newProductId,
                                    stockBalanceId: lastUpdatedBal?._id,
                                    expiry: item.expiry,
                                    batchNumber: item.batchNumber,
                                    quantityDelta: -newQty,
                                    sellingPrice: item.sellingPrice,
                                    unitCost: item.purchasingPrice,
                                    locationId: itemLoc || undefined
                                }
                            },
                            session ? { session } : {}
                        );

                        touchedProductIds.add(newProductId);
                    }
                    // 2c. Same product, update quantity / expiry / pricing
                    else {
                        const itemLoc = update.locationId || update.location || (locationDoc && locationDoc._id) || header.location || null;
                        if (expiryChanged) {
                            // Return old quantity to old expiry batch
                            let oldBal = null;
                            if (item.stockBalanceId) {
                                oldBal = await StockBalance.findById(item.stockBalanceId).session(session);
                            }
                            if (!oldBal && oldExpiry) {
                                oldBal = await findMatchingStockBalance(oldProductId, oldExpiry, item.batchNumber, item.locationId, session);
                            }
                            if (!oldBal) {
                                oldBal = await StockBalance.findOne({ productId: oldProductId }).sort({ createdAt: -1 }).session(session);
                            }
                            if (oldBal) {
                                await StockBalance.findByIdAndUpdate(oldBal._id, { $inc: { quantity: oldQty } }, { session });
                            }

                            // Deduct new quantity from new expiry batch
                            const { eligibleBalances, totalAvailable } = await resolveEligibleBalances({
                                productId: oldProductId,
                                expiry: update.expiry,
                                stockBalanceId: update.stockBalanceId,
                                stockBalanceIds: update.stockBalanceIds,
                                locationId: itemLoc,
                                session,
                                StockBalanceModel: StockBalance
                            });

                            if (totalAvailable < newQty) {
                                throw new Error(`Insufficient stock for updated expiry batch. Requested: ${newQty}, Available: ${totalAvailable}`);
                            }

                            let remaining = newQty;
                            let lastBal = null;
                            for (const b of eligibleBalances) {
                                if (remaining <= 0) break;
                                const balQty = Number(b.quantity) || 0;
                                if (balQty <= 0) continue;
                                const takeQty = Math.min(remaining, balQty);
                                const updatedBal = await StockBalance.findOneAndUpdate(
                                    { _id: b._id, productId: new mongoose.Types.ObjectId(String(oldProductId)), quantity: { $gte: takeQty } },
                                    { $inc: { quantity: -takeQty } },
                                    { new: true, session }
                                );
                                if (!updatedBal) {
                                    throw new Error(`Stock changed concurrently during expiry update.`);
                                }
                                lastBal = updatedBal;
                                remaining -= takeQty;
                            }
                            item.expiry = lastBal?.expiry || update.expiry;
                            if (lastBal) {
                                item.stockBalanceId = lastBal._id;
                                item.batchNumber = lastBal.batchNumber || "";
                            }
                        } else {
                            const diff = newQty - oldQty;
                            if (diff > 0) {
                                const { eligibleBalances, totalAvailable } = await resolveEligibleBalances({
                                    productId: oldProductId,
                                    expiry: item.expiry,
                                    stockBalanceId: item.stockBalanceId,
                                    locationId: itemLoc,
                                    session,
                                    StockBalanceModel: StockBalance
                                });

                                if (totalAvailable < diff) {
                                    throw new Error(`Insufficient stock to increase quantity. Needed: ${diff}, Available: ${totalAvailable}`);
                                }

                                let remaining = diff;
                                for (const bal of eligibleBalances) {
                                    if (remaining <= 0) break;
                                    const balQty = Number(bal.quantity) || 0;
                                    if (balQty <= 0) continue;
                                    const takeQty = Math.min(remaining, balQty);
                                    const updatedBal = await StockBalance.findOneAndUpdate(
                                        { _id: bal._id, productId: new mongoose.Types.ObjectId(String(oldProductId)), quantity: { $gte: takeQty } },
                                        { $inc: { quantity: -takeQty } },
                                        { new: true, session }
                                    );
                                    if (!updatedBal) {
                                        throw new Error(`Stock changed concurrently while increasing quantity.`);
                                    }
                                    remaining -= takeQty;
                                }
                            } else if (diff < 0) {
                                const returnQty = Math.abs(diff);
                                let bal = null;
                                if (item.stockBalanceId) {
                                    bal = await StockBalance.findById(item.stockBalanceId).session(session);
                                }
                                if (!bal && item.expiry) {
                                    bal = await findMatchingStockBalance(item.productId, item.expiry, item.batchNumber, itemLoc, session);
                                }
                                if (!bal) {
                                    bal = await StockBalance.findOne({ productId: item.productId }).sort({ createdAt: -1 }).session(session);
                                }

                                if (bal) {
                                    await StockBalance.findByIdAndUpdate(bal._id, { $inc: { quantity: returnQty } }, { session });
                                } else {
                                    await StockBalance.create(
                                        [{
                                            productId: item.productId,
                                            locationId: itemLoc || null,
                                            expiry: normalizeExpiryDate(item.expiry),
                                            batchNumber: item.batchNumber || null,
                                            quantity: returnQty,
                                            purchasingPrice: item.purchasingPrice || 0,
                                            sellingPrice: item.sellingPrice || 0
                                        }],
                                        session ? { session } : {}
                                    );
                                }
                            }
                        }

                        item.quantity = newQty;
                        if (sellingPrice !== undefined && sellingPrice !== null) {
                            item.sellingPrice = Number(sellingPrice);
                        }
                        if (update.discountPercentage !== undefined && update.discountPercentage !== null) {
                            let discPct = Number(update.discountPercentage);
                            if (isNaN(discPct) || discPct < 0 || discPct > 100) {
                                throw new Error("Discount percentage must be between 0 and 100");
                            }
                            item.discountPercentage = discPct;
                        }
                        const itemPrice = Number(item.sellingPrice || 0);
                        const itemTotal = Math.round((newQty * itemPrice) * 100) / 100;
                        const discountAmount = Math.round((itemTotal * (item.discountPercentage || 0) / 100) * 100) / 100;
                        const netTotal = Math.round((itemTotal - discountAmount) * 100) / 100;

                        item.itemTotal = itemTotal;
                        item.discountAmount = discountAmount;
                        item.netTotal = netTotal;

                        if (remarks !== undefined) {
                            item.remarks = remarks;
                        }
                        await item.save(session ? { session } : {});

                        await InventoryTransaction.updateMany(
                            { referenceId: item._id },
                            {
                                $set: {
                                    expiry: item.expiry,
                                    batchNumber: item.batchNumber || "",
                                    quantityDelta: -newQty,
                                    sellingPrice: item.sellingPrice,
                                    locationId: itemLoc || undefined
                                }
                            },
                            session ? { session } : {}
                        );

                        touchedProductIds.add(oldProductId);
                    }
                }
            }

            for (const pId of touchedProductIds) {
                await recalculateRunningBalances(pId, session);
            }

            await updateHeaderTotals(header._id, session);

            return "Bulk update completed";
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
                    const resMsg = await executeUpdate(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({ msg: "success", result: resMsg });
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
                        try {
                            const fallbackMsg = await executeUpdate(null);
                            return res.status(200).json({ msg: "success", result: fallbackMsg });
                        } catch (fallbackError) {
                            return res.status(400).json({ msg: "error", result: fallbackError.message });
                        }
                    }

                    return res.status(400).json({ msg: "error", result: txError.message });
                }
            } else {
                try {
                    const fallbackMsg = await executeUpdate(null);
                    return res.status(200).json({ msg: "success", result: fallbackMsg });
                } catch (fallbackError) {
                    return res.status(400).json({ msg: "error", result: fallbackError.message });
                }
            }
        } catch (err) {
            console.error("stockOutBulkUpdate error:", err);
            return res.status(500).json({ msg: "error", result: err.message });
        }
    },

    async updateStockOut(req, res) {
        return stockOutController.stockOutUpdateQuantity(req, res);
    },

    async deleteStockOut(req, res) {
        const AuditLog = require("../models/AuditLogModule");

        // Resolve identifier: support DELETE /documents/:id (MongoDB _id),
        // POST /deleteStockOut (body.docNo), POST /deleteStockOut/:id (body/params id=docNo)
        const paramId = req.params?.id;          // could be MongoDB _id or docNo
        const bodyDocNo = req.body?.docNo;
        const bodyId = req.body?.id;

        const executeDelete = async (session) => {
            let header = null;

            // 1. Resolve the StockOutHeader
            // Try paramId as MongoDB _id first, then as docNo, then fall back to body
            if (paramId) {
                if (typeof paramId === 'string' && /^[0-9a-fA-F]{24}$/.test(paramId)) {
                    header = await StockOutHeader.findById(paramId).session(session);
                }
                if (!header && !isNaN(Number(paramId))) {
                    header = await StockOutHeader.findOne({ docNo: Number(paramId) }).session(session);
                }
            }
            if (!header && bodyDocNo) {
                header = await StockOutHeader.findOne({ docNo: Number(bodyDocNo) }).session(session);
            }
            if (!header && bodyId) {
                if (typeof bodyId === 'string' && /^[0-9a-fA-F]{24}$/.test(bodyId)) {
                    header = await StockOutHeader.findById(bodyId).session(session);
                }
                if (!header && !isNaN(Number(bodyId))) {
                    header = await StockOutHeader.findOne({ docNo: Number(bodyId) }).session(session);
                }
            }

            if (!header) {
                const err = new Error("Stock Out Document not found");
                err.statusCode = 404;
                throw err;
            }

            const docNo = header.docNo;
            const headerId = header._id;

            // 2. Fetch all line items
            const items = await StockOutItem.find({ stockOutHeaderId: headerId }).session(session);

            const touchedProductIds = new Set();

            // 3. For each line item: reverse stock balance + delete transactions
            for (const item of items) {
                const productId = item.productId;
                const returnQty = Number(item.quantity || 0);
                if (returnQty <= 0) continue;

                // Match exact stockBalanceId first if available
                // Match exact stockBalanceId first if available
                let bal = null;
                if (item.stockBalanceId) {
                    bal = await StockBalance.findOne({
                        _id: item.stockBalanceId,
                        productId: productId
                    }).session(session);
                }
                if (!bal && item.expiry) {
                    bal = await findMatchingStockBalance(productId, item.expiry, item.batchNumber, item.locationId, session);
                }
                if (!bal && item.batchNumber) {
                    bal = await StockBalance.findOne({
                        productId: productId,
                        batchNumber: item.batchNumber
                    }).session(session);
                }
                if (!bal) {
                    bal = await StockBalance.findOne({ productId: productId }).sort({ createdAt: -1 }).session(session);
                }

                if (bal) {
                    bal.quantity = (bal.quantity || 0) + returnQty;
                    await bal.save(session ? { session } : {});
                } else {
                    // No batch found - recreate the balance record (same as bulkUpdate)
                    await StockBalance.create(
                        [{
                            productId: productId,
                            expiry: normalizeExpiryDate(item.expiry),
                            batchNumber: item.batchNumber || "",
                            quantity: returnQty,
                            purchasingPrice: item.purchasingPrice || 0,
                            sellingPrice: item.sellingPrice || 0
                        }],
                        session ? { session } : {}
                    );
                }

                touchedProductIds.add(String(productId));
            }

            // Remove all inventory transactions that reference this document or its line items
            const itemIds = items.map(i => i._id);
            await InventoryTransaction.deleteMany(
                {
                    $or: [
                        { referenceId: { $in: itemIds } },
                        { docNo: docNo, transactionType: "STOCK_OUT" },
                        { docNo: docNo, referenceType: "StockOut" }
                    ]
                },
                session ? { session } : {}
            );

            // 4. Recalculate running balances for every affected product
            for (const pId of touchedProductIds) {
                await recalculateRunningBalances(pId, session);
            }

            // 5. Delete all StockOutItems for this document
            await StockOutItem.deleteMany(
                { stockOutHeaderId: headerId },
                session ? { session } : {}
            );

            // 6. Delete any StockOutPdf records linked to this docNo
            try {
                const StockOutPdf = require("../models/StockOutPdfModule");
                await StockOutPdf.deleteMany({ docNo }, session ? { session } : {});
            } catch (e) {
                console.error("Error deleting StockOutPdf records:", e.message);
            }

            // 7. Delete the StockOutHeader
            await StockOutHeader.findByIdAndDelete(headerId, session ? { session } : {});

            // 8. Write audit log
            try {
                const auditItems = items.map(i => ({
                    productId: i.productId,
                    quantity: i.quantity,
                    expiry: i.expiry,
                    batchNumber: i.batchNumber
                }));
                const totalQtyReversed = items.reduce((s, i) => s + (i.quantity || 0), 0);
                const grandTotal = header.grandTotal || 0;
                await AuditLog.create([{
                    docNo,
                    docType: "StockOut",
                    productId: items[0]?.productId || new mongoose.Types.ObjectId(),
                    productName: `Document #${docNo} deleted - ${items.length} line(s)`,
                    previousValue: {
                        action: "DELETE_STOCK_OUT_DOCUMENT",
                        location: header.location,
                        grandTotal,
                        totalQtyReversed,
                        items: auditItems,
                        deletedAt: new Date()
                    },
                    newValue: null,
                    updatedBy: req.user?._id || header.createdBy || new mongoose.Types.ObjectId(),
                    updatedByRole: req.user?.role || header.createdByRole || "user"
                }], session ? { session } : {});
            } catch (e) {
                // Audit log failure must NOT abort the deletion
                console.error("Audit log write failed (non-fatal):", e.message);
            }

            return {
                docNo,
                itemsDeleted: items.length,
                stockReversed: Array.from(touchedProductIds)
            };
        };

        try {
            // Attempt with session/transaction, fall back to non-transactional
            // (identical pattern used by bulkUpdate)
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
                    const result = await executeDelete(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({
                        msg: "success",
                        result: `Stock Out Document #${result.docNo} deleted successfully. Stock quantities have been restored.`
                    });
                } catch (txError) {
                    await session.abortTransaction();
                    session.endSession();

                    if (txError.statusCode === 404) {
                        return res.status(404).json({ msg: "error", error: "Stock Out Document not found" });
                    }

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        try {
                            const result = await executeDelete(null);
                            return res.status(200).json({
                                msg: "success",
                                result: `Stock Out Document #${result.docNo} deleted successfully. Stock quantities have been restored.`
                            });
                        } catch (fallbackError) {
                            if (fallbackError.statusCode === 404) {
                                return res.status(404).json({ msg: "error", error: "Stock Out Document not found" });
                            }
                            console.error("deleteStockOut fallback error:", fallbackError);
                            return res.status(500).json({ msg: "error", error: "Deletion failed. No changes were made." });
                        }
                    }

                    console.error("deleteStockOut transaction error:", txError);
                    return res.status(500).json({ msg: "error", error: "Deletion failed. No changes were made." });
                }
            } else {
                try {
                    const result = await executeDelete(null);
                    return res.status(200).json({
                        msg: "success",
                        result: `Stock Out Document #${result.docNo} deleted successfully. Stock quantities have been restored.`
                    });
                } catch (fallbackError) {
                    if (fallbackError.statusCode === 404) {
                        return res.status(404).json({ msg: "error", error: "Stock Out Document not found" });
                    }
                    console.error("deleteStockOut error:", fallbackError);
                    return res.status(500).json({ msg: "error", error: "Deletion failed. No changes were made." });
                }
            }
        } catch (err) {
            console.error("deleteStockOut outer error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async updateDocument(req, res) {
        try {
            const { docNo, id, documentId } = { ...req.params, ...req.body };
            const inputDate = req.body?.documentDate || req.body?.date || req.body?.document_date;

            const targetDocNo = docNo || documentId || id;
            if (!targetDocNo) {
                return res.status(400).json({ msg: "error", result: "Document identifier required" });
            }

            let header = null;
            if (targetDocNo && !isNaN(Number(targetDocNo))) {
                header = await StockOutHeader.findOne({ docNo: Number(targetDocNo) });
            }
            if (!header && mongoose.Types.ObjectId.isValid(targetDocNo)) {
                header = await StockOutHeader.findById(targetDocNo);
            }

            if (!header) {
                return res.status(404).json({ msg: "error", result: "Stock Out document not found" });
            }

            if (inputDate !== undefined && inputDate !== null) {
                const parsedDate = new Date(inputDate);
                if (isNaN(parsedDate.getTime())) {
                    return res.status(400).json({ msg: "error", result: "Invalid date value" });
                }
                header.date = parsedDate;

                await InventoryTransaction.updateMany(
                    { docNo: header.docNo },
                    { $set: { date: parsedDate } }
                );

                try {
                    const StockOutPdf = require("../models/StockOutPdfModule");
                    await StockOutPdf.updateMany(
                        { docNo: header.docNo },
                        { $set: { date: parsedDate } }
                    );
                } catch (e) {
                    console.error("Error updating StockOutPdf date:", e);
                }
            }

            const targetLoc = req.body?.locationId || req.body?.location;
            if (targetLoc) {
                if (!mongoose.Types.ObjectId.isValid(targetLoc)) {
                    return res.status(400).json({ msg: "error", result: "Invalid location identifier" });
                }
                const locDoc = await Location.findById(targetLoc);
                if (!locDoc) {
                    return res.status(400).json({ msg: "error", result: "Selected location not found" });
                }
                header.location = locDoc._id;

                await InventoryTransaction.updateMany(
                    { docNo: header.docNo },
                    { $set: { locationId: locDoc._id } }
                );

                try {
                    const StockOutPdf = require("../models/StockOutPdfModule");
                    await StockOutPdf.updateMany(
                        { docNo: header.docNo },
                        {
                            $set: {
                                locationId: locDoc._id,
                                locationName: locDoc.name,
                                trainerName: locDoc.trainerName || "",
                                veterinarian: locDoc.doctorName || ""
                            }
                        }
                    );
                } catch (e) {
                    console.error("Error updating StockOutPdf location in updateDocument:", e);
                }
            }

            if (req.body?.remarks !== undefined) {
                header.remarks = req.body.remarks;
            }

            await header.save();

            return res.status(200).json({
                msg: "success",
                result: {
                    _id: header._id,
                    docNo: header.docNo,
                    location: header.location,
                    date: header.date,
                    createdAt: header.createdAt
                }
            });
        } catch (err) {
            console.error("updateDocument error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    }
};

stockOutController.updateHeaderTotals = updateHeaderTotals;
module.exports = stockOutController;
